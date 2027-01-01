// SPDX-License-Identifier: Apache-2.0

// scope-browser is how an agent in a VM or job uses the browser tab that a user
// lends it. It speaks workfort.scope.v1 to Scope on the user's computer, over the
// address from --endpoint, NEXUS_DEVICE_BROWSER or Nexus's list of what is lent.
// Each run is one connection with one action; only "files" asks once per page of
// its list.
package main

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"net"
	"net/netip"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/browserbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

const (
	endpointEnv = "NEXUS_DEVICE_BROWSER"
	// connectTime is for the connection and the hello.
	connectTime = 30 * time.Second
	// answerGrace is how much longer than the action its answer may take.
	answerGrace = 30 * time.Second
)

// The exit codes.
const (
	exitOK = iota
	// exitRefused: Scope answered with an error.
	exitRefused
	exitUsage
	// exitLost: no connection, or none any more.
	exitLost
)

// version is set by the release build (-ldflags "-X main.version=…").
var version = "dev"

const usage = `Usage: scope-browser [--endpoint <ip>:<port>] <command> [options]
       scope-browser --version

  capabilities                               what the user allows now
  snapshot                                   the page as a tree; its refs name elements
  screenshot --output <file|-> [--format png|jpeg] [--max-width n] [--max-height n] [--max-bytes n]
  navigate   --url <url>
  click      --ref <ref>
  type       --ref <ref> (--text <text> | --text-stdin) [--replace] [--submit]
  select     --ref <ref> [--value <value>]...
  scroll     [--ref <ref>] [--dx <pixels>] [--dy <pixels>]
  files                                      the files that the user shares, with their IDs
  upload     --ref <ref> --file-id <id>...   shared files; several only into a field that takes several
  wait       (--duration <time> | --text <text>)
  cancel     --target <request id>

Every command also takes --timeout <time> and --request-id <id>. Large files need
a longer time than the default, such as --timeout 10m.

The result is one JSON object on stdout; with "screenshot --output -" the picture
is there instead, and the JSON on stderr. "effects" says what is known about the
page: completed, none or unknown. After "unknown", take a snapshot before you
decide what to do; nothing is ever sent again by itself.

Exit codes: 0 done, 1 refused or failed, 2 wrong usage, 3 no connection or lost.

A session is one connection. Ctrl-C and SIGTERM cancel the action of this run.
"cancel" can only name a request of its own session, so it answers NOT_FOUND for
that of another run; but as any new connection it ends what that run was doing.

The address is that of --endpoint, else of ` + endpointEnv + `, else of the one
browser in the list that Nexus keeps of the devices lent to this machine. Every run
reads the list again, from the file in ` + devicesEnv + `, else in
` + adjutantDevicesEnv + `, else ` + devicesFile + `.
Without a browser in it the exit code is 3. With several it is 2, and "browsers" has
the lease_id and endpoint of each, for --endpoint.
`

type failure struct {
	Code        string `json:"code"`
	Message     string `json:"message"`
	NotExecuted bool   `json:"not_executed"`
}

type output struct {
	OK                bool            `json:"ok"`
	Action            string          `json:"action,omitempty"`
	RequestID         string          `json:"request_id,omitempty"`
	SessionGeneration uint64          `json:"session_generation,omitempty"`
	Effects           string          `json:"effects"`
	TargetOrigin      *string         `json:"target_origin,omitempty"`
	Capabilities      *[]string       `json:"capabilities,omitempty"`
	Snapshot          json.RawMessage `json:"snapshot,omitempty"`
	Screenshot        *screenshot     `json:"screenshot,omitempty"`
	Files             *[]sharedFile   `json:"files,omitempty"`
	CancelResult      *cancelResult   `json:"cancel_result,omitempty"`
	// Browsers are those to choose from, when several are lent.
	Browsers []lentBrowser `json:"browsers,omitempty"`
	Error    *failure      `json:"error,omitempty"`
}

type screenshot struct {
	Format string `json:"format"`
	Width  uint32 `json:"width"`
	Height uint32 `json:"height"`
	Bytes  int    `json:"bytes"`
	Output string `json:"output"`
}

// sharedFile is one file that the user shares. Its path starts at what they chose.
type sharedFile struct {
	FileID       string `json:"file_id"`
	RelativePath string `json:"relative_path"`
	SizeBytes    int64  `json:"size_bytes"`
}

type cancelResult struct {
	Target  string `json:"target_request_id"`
	Outcome string `json:"outcome"`
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	os.Exit(run(ctx, os.Args[1:], os.Getenv, os.Stdin, os.Stdout, os.Stderr))
}

// command is one run.
type command struct {
	name string
	// endpoint is empty when Nexus's list has to say it.
	endpoint string
	request  *browserv1.BrowserBridgeRequest
	// file is where a screenshot goes.
	file string
}

func run(ctx context.Context, args []string, env func(string) string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 1 && args[0] == "--version" {
		fmt.Fprintln(stdout, "scope-browser", version)
		return exitOK
	}
	c, err := parse(args, env, stdin)
	if errors.Is(err, flag.ErrHelp) {
		fmt.Fprint(stdout, usage)
		return exitOK
	}
	report := stdout
	if c != nil && c.file == "-" {
		report = stderr
	}
	out := output{Effects: "none"}
	code := exitUsage
	if err != nil {
		out.Error = &failure{"USAGE", err.Error(), true}
	} else {
		code = exitOK
		if c.endpoint == "" {
			code = c.find(env, &out)
		}
		if code == exitOK {
			code = c.perform(ctx, &out, stdout)
		}
	}
	out.OK = out.Error == nil
	e := json.NewEncoder(report)
	e.SetEscapeHTML(false)
	if err := e.Encode(out); err != nil {
		fmt.Fprintln(stderr, "scope-browser:", err)
		return max(code, exitRefused)
	}
	return code
}

type list []string

func (l *list) String() string     { return strings.Join(*l, ",") }
func (l *list) Set(s string) error { *l = append(*l, s); return nil }

func flags(name string) *flag.FlagSet {
	f := flag.NewFlagSet(name, flag.ContinueOnError)
	f.SetOutput(io.Discard)
	return f
}

func milliseconds(d time.Duration) (uint32, error) {
	ms := (d + time.Millisecond - 1) / time.Millisecond
	if d < 0 || ms > math.MaxUint32 {
		return 0, fmt.Errorf("the time %s is out of range", d)
	}
	return uint32(ms), nil
}

func parse(args []string, env func(string) string, stdin io.Reader) (*command, error) {
	c := &command{}
	global := flags("scope-browser")
	global.StringVar(&c.endpoint, "endpoint", "", "")
	if err := global.Parse(args); err != nil {
		return nil, err
	}
	if global.NArg() == 0 {
		return nil, errors.New("a command is missing; see --help")
	}
	c.name = global.Arg(0)
	r := &browserv1.BrowserBridgeRequest{}
	c.request = r

	f := flags(c.name)
	f.StringVar(&c.endpoint, "endpoint", c.endpoint, "")
	f.StringVar(&r.RequestId, "request-id", rand.Text(), "")
	timeout := f.Duration("timeout", 0, "")
	required := []string{}
	need := func(p *string, name string) { f.StringVar(p, name, "", ""); required = append(required, name) }
	// finish is for what depends on several options.
	finish := func() error { return nil }

	switch c.name {
	case "capabilities":
		r.Action = &browserv1.BrowserBridgeRequest_GetCapabilities{GetCapabilities: &browserv1.BrowserGetCapabilitiesAction{}}
	case "snapshot":
		r.Action = &browserv1.BrowserBridgeRequest_Snapshot{Snapshot: &browserv1.BrowserSnapshotAction{}}
	case "screenshot":
		a := &browserv1.BrowserScreenshotAction{}
		r.Action = &browserv1.BrowserBridgeRequest_Screenshot{Screenshot: a}
		need(&c.file, "output")
		format := f.String("format", "png", "")
		width, height, size := f.Uint("max-width", 0, ""), f.Uint("max-height", 0, ""), f.Uint("max-bytes", 0, "")
		finish = func() error {
			switch *format {
			case "png":
				a.Format = browserv1.BrowserImageFormat_BROWSER_IMAGE_FORMAT_PNG
			case "jpeg":
				a.Format = browserv1.BrowserImageFormat_BROWSER_IMAGE_FORMAT_JPEG
			default:
				return errors.New("--format is png or jpeg")
			}
			if max(*width, *height) > browserbridge.MaxScreenshotSide || *size > browserbridge.MaxScreenshotBytes {
				return fmt.Errorf("a screenshot has at most %d pixels on a side and %d bytes", browserbridge.MaxScreenshotSide, browserbridge.MaxScreenshotBytes)
			}
			a.MaxWidth, a.MaxHeight, a.MaxBytes = uint32(*width), uint32(*height), uint32(*size)
			return nil
		}
	case "navigate":
		a := &browserv1.BrowserNavigateAction{}
		r.Action = &browserv1.BrowserBridgeRequest_Navigate{Navigate: a}
		need(&a.Url, "url")
	case "click":
		a := &browserv1.BrowserClickAction{}
		r.Action = &browserv1.BrowserBridgeRequest_Click{Click: a}
		need(&a.ElementRef, "ref")
	case "type":
		a := &browserv1.BrowserTypeAction{}
		r.Action = &browserv1.BrowserBridgeRequest_Type{Type: a}
		need(&a.ElementRef, "ref")
		f.StringVar(&a.Text, "text", "", "")
		f.BoolVar(&a.Replace, "replace", false, "")
		f.BoolVar(&a.Submit, "submit", false, "")
		// Other programs can see the arguments of this one, but not its input.
		fromStdin := f.Bool("text-stdin", false, "")
		finish = func() error {
			given := isSet(f, "text")
			if *fromStdin == given {
				return errors.New("type needs either --text or --text-stdin")
			}
			if !*fromStdin {
				return nil
			}
			b, err := io.ReadAll(io.LimitReader(stdin, browserbridge.MaxRequestBytes+1))
			if len(b) > browserbridge.MaxRequestBytes {
				return errors.New("the text is too long")
			}
			a.Text = string(b)
			return err
		}
	case "select":
		a := &browserv1.BrowserSelectAction{}
		r.Action = &browserv1.BrowserBridgeRequest_Select{Select: a}
		need(&a.ElementRef, "ref")
		f.Var((*list)(&a.Values), "value", "")
	case "scroll":
		a := &browserv1.BrowserScrollAction{}
		r.Action = &browserv1.BrowserBridgeRequest_Scroll{Scroll: a}
		f.StringVar(&a.ElementRef, "ref", "", "")
		dx, dy := f.Int64("dx", 0, ""), f.Int64("dy", 0, "")
		finish = func() error {
			if min(*dx, *dy) < math.MinInt32 || max(*dx, *dy) > math.MaxInt32 {
				return errors.New("--dx or --dy is out of range")
			}
			a.DeltaX, a.DeltaY = int32(*dx), int32(*dy)
			return nil
		}
	case "upload":
		a := &browserv1.BrowserUploadApprovedFileAction{}
		r.Action = &browserv1.BrowserBridgeRequest_UploadApprovedFile{UploadApprovedFile: a}
		need(&a.ElementRef, "ref")
		var ids list
		f.Var(&ids, "file-id", "")
		required = append(required, "file-id")
		finish = func() error {
			for _, id := range ids {
				if id == "" || strings.ContainsAny(id, `/\`) {
					return errors.New("--file-id is the ID of a file that the user approved in Scope, never a path")
				}
			}
			// Scope before v0.189 of the contract knows only the one ID.
			if len(ids) == 1 {
				a.FileId = ids[0]
			} else {
				a.FileIds = ids
			}
			return nil
		}
	case "files":
		r.Action = &browserv1.BrowserBridgeRequest_ListApprovedFiles{ListApprovedFiles: &browserv1.BrowserListApprovedFilesAction{}}
	case "wait":
		a := &browserv1.BrowserWaitAction{}
		r.Action = &browserv1.BrowserBridgeRequest_Wait{Wait: a}
		duration, text := f.Duration("duration", 0, ""), f.String("text", "", "")
		finish = func() error {
			if (*duration > 0) == (*text != "") {
				return errors.New("wait needs either --duration or --text")
			}
			if *text != "" {
				a.Until = &browserv1.BrowserWaitAction_VisibleText{VisibleText: *text}
				return nil
			}
			ms, err := milliseconds(*duration)
			a.Until = &browserv1.BrowserWaitAction_DurationMs{DurationMs: ms}
			// The default would end a long wait early.
			if longer := *duration + 5*time.Second; *timeout == 0 && longer > browserbridge.DefaultTimeout {
				*timeout = longer
			}
			return err
		}
	case "cancel":
		a := &browserv1.BrowserCancelAction{}
		r.Action = &browserv1.BrowserBridgeRequest_Cancel{Cancel: a}
		need(&a.TargetRequestId, "target")
	case "help":
		return nil, flag.ErrHelp
	default:
		return nil, fmt.Errorf("unknown command %q; see --help", c.name)
	}
	if err := f.Parse(global.Args()[1:]); err != nil {
		return nil, err
	}
	if f.NArg() != 0 {
		return nil, fmt.Errorf("unexpected argument %q", f.Arg(0))
	}
	for _, name := range required {
		if f.Lookup(name).Value.String() == "" {
			return nil, fmt.Errorf("--%s is missing", name)
		}
	}
	if err := finish(); err != nil {
		return nil, err
	}
	if n := len(r.RequestId); n == 0 || n > browserbridge.MaxRequestID {
		return nil, fmt.Errorf("--request-id has 1 to %d bytes", browserbridge.MaxRequestID)
	}
	var err error
	if r.TimeoutMs, err = milliseconds(*timeout); err != nil {
		return nil, err
	}
	// An empty --endpoint is a mistake, and no reason to take another browser.
	if !isSet(global, "endpoint") && !isSet(f, "endpoint") {
		if c.endpoint = env(endpointEnv); c.endpoint == "" {
			return c, nil
		}
	}
	if _, err := netip.ParseAddrPort(c.endpoint); err != nil {
		return nil, errors.New("the endpoint must be <ip>:<port>")
	}
	return c, nil
}

func isSet(f *flag.FlagSet, name string) (set bool) {
	f.Visit(func(g *flag.Flag) { set = set || g.Name == name })
	return set
}

func short(name, prefix string) string { return strings.TrimPrefix(name, prefix) }

func (c *command) perform(ctx context.Context, out *output, stdout io.Writer) int {
	r := c.request
	out.Action, out.RequestID = c.name, r.RequestId
	lost := func(code string, err error) int {
		out.Error = &failure{code, err.Error(), out.Effects == "none"}
		return exitLost
	}

	dialing, cancel := context.WithTimeout(ctx, connectTime)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(dialing, "tcp", c.endpoint)
	if err != nil {
		return lost("NOT_CONNECTED", errors.New("no connection to the browser"))
	}
	defer conn.Close()
	stop := context.AfterFunc(dialing, func() { conn.Close() })
	client, err := browserbridge.Connect(conn)
	if !stop() && err == nil {
		err = dialing.Err()
	}
	if err != nil {
		return lost("NOT_CONNECTED", err)
	}
	out.SessionGeneration = client.Hello.GetSessionGeneration()

	timeout := cmp.Or(time.Duration(r.TimeoutMs)*time.Millisecond, browserbridge.DefaultTimeout)
	files := []sharedFile{}
	var answer *browserbridge.Answer
	for {
		_ = conn.SetDeadline(time.Now().Add(timeout + answerGrace))
		answer, err = client.Do(ctx, r)
		if err != nil {
			break
		}
		page := answer.Response.GetApprovedFiles()
		if page == nil {
			break
		}
		for _, k := range page.GetFiles() {
			files = append(files, sharedFile{k.GetFileId(), k.GetRelativePath(), k.GetSizeBytes()})
		}
		if page.GetNextCursor() == "" {
			out.Files = &files
			break
		}
		// A cursor is good only on this connection, so one run reads them all.
		r = &browserv1.BrowserBridgeRequest{RequestId: rand.Text(), TimeoutMs: r.TimeoutMs, Action: &browserv1.BrowserBridgeRequest_ListApprovedFiles{
			ListApprovedFiles: &browserv1.BrowserListApprovedFilesAction{Cursor: page.GetNextCursor()},
		}}
	}
	switch {
	case errors.Is(err, browserbridge.ErrFrameTooLarge) && !errors.Is(err, browserbridge.ErrLost):
		out.Error = &failure{"FRAME_TOO_LARGE", "the request is too large", true}
		return exitUsage
	case err != nil:
		out.Effects = "unknown"
		var ended *browserbridge.Error
		if errors.As(err, &ended) {
			return lost(short(ended.Code.String(), "BROWSER_ERROR_CODE_"), errors.New(ended.Message))
		}
		return lost("CONNECTION_LOST", err)
	}
	if k := answer.Cancel; k != nil {
		out.CancelResult = cancelled(k)
	}
	return c.report(client, answer, out, stdout)
}

func cancelled(k *browserv1.BrowserCancelResult) *cancelResult {
	return &cancelResult{k.GetTargetRequestId(), short(k.GetOutcome().String(), "BROWSER_CANCEL_OUTCOME_")}
}

func (c *command) report(client *browserbridge.Client, answer *browserbridge.Answer, out *output, stdout io.Writer) int {
	out.Effects = "completed"
	switch a := answer.Response.GetResult().(type) {
	case *browserv1.BrowserBridgeResponse_Error:
		out.Effects = "unknown"
		if a.Error.GetNotExecuted() {
			out.Effects = "none"
		}
		out.Error = &failure{short(a.Error.GetCode().String(), "BROWSER_ERROR_CODE_"), a.Error.GetMessage(), a.Error.GetNotExecuted()}
		return exitRefused
	case *browserv1.BrowserBridgeResponse_Capabilities:
		names := []string{}
		for _, k := range a.Capabilities.GetCapabilities() {
			if _, known := browserv1.BrowserCapability_name[int32(k)]; known {
				names = append(names, strings.ToLower(short(k.String(), "BROWSER_CAPABILITY_")))
			}
		}
		slices.Sort(names)
		out.Capabilities, out.TargetOrigin = &names, &client.Hello.TargetOrigin
	case *browserv1.BrowserBridgeResponse_Snapshot:
		b, err := browserv1.MarshalJSON(a.Snapshot)
		if err != nil {
			out.Error = &failure{"OUTPUT", "the snapshot can't be written", false}
			return exitRefused
		}
		out.Snapshot = b
	case *browserv1.BrowserBridgeResponse_ApprovedFiles:
	case *browserv1.BrowserBridgeResponse_ActionOk:
		out.TargetOrigin = &a.ActionOk.TargetOrigin
	case *browserv1.BrowserBridgeResponse_CancelResult:
		out.CancelResult = cancelled(a.CancelResult)
	case *browserv1.BrowserBridgeResponse_Screenshot:
		k := a.Screenshot
		out.Screenshot = &screenshot{strings.ToLower(short(k.GetFormat().String(), "BROWSER_IMAGE_FORMAT_")), k.GetWidth(), k.GetHeight(), len(answer.Picture), c.file}
		var err error
		if c.file == "-" {
			_, err = stdout.Write(answer.Picture)
		} else {
			err = os.WriteFile(c.file, answer.Picture, 0o600)
		}
		if err != nil {
			out.Error = &failure{"OUTPUT", err.Error(), false}
			return exitRefused
		}
	default:
		out.Effects = "unknown"
		out.Error = &failure{"UNKNOWN_RESULT", "Scope sent a result that this version doesn't know", false}
		return exitRefused
	}
	return exitOK
}
