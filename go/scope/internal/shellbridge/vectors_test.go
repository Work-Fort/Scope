// SPDX-License-Identifier: Apache-2.0

package shellbridge

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/iotest"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

// These tests run the contract vectors of Work-Fort/Proto against this package:
// contract-tests/scope_shell_bridge_v1.json, whose description says what they mean.

type vectorMessage struct {
	ID        string
	Body      json.RawMessage
	BinaryHex string `json:"binary_hex"`
}

type vectorStep struct {
	Op                string
	SessionGeneration uint64 `json:"session_generation,string"`
	Request           json.RawMessage
	Error             string
	Stream            string
	Data              []byte
	Result            json.RawMessage
	Sends             []json.RawMessage
}

type vectors struct {
	Limits    map[string]int
	Requests  []vectorMessage
	Responses []vectorMessage
	Hellos    []struct {
		vectorMessage
		Accepted bool
		Limits   *struct {
			Request, Response, Command uint32
			OutputChunk                uint32 `json:"output_chunk"`
		}
	}
	RequestChecks []struct {
		vectorMessage
		Code string
	} `json:"request_checks"`
	Framing []struct {
		ID, Frame       string
		Reads, Messages []string
		Error           string
		Incomplete      bool
	}
	Outputs []struct {
		ID                  string
		MaxOutputChunkBytes uint32 `json:"max_output_chunk_bytes"`
		Chunks              []json.RawMessage
		Result              string
		StdoutHex           string `json:"stdout_hex"`
		StderrHex           string `json:"stderr_hex"`
	}
	Sessions []struct {
		ID         string
		MaxWaiting int `json:"max_waiting"`
		Steps      []vectorStep
		Started    []string
		Open       bool
	}
}

var loadVectors = sync.OnceValues(func() (v vectors, err error) {
	dir, err := exec.Command("go", "list", "-m", "-f", "{{.Dir}}", "github.com/Work-Fort/Proto").Output()
	if err != nil {
		return v, err
	}
	b, err := os.ReadFile(filepath.Join(strings.TrimSpace(string(dir)), "contract-tests", "scope_shell_bridge_v1.json"))
	if err != nil {
		return v, err
	}
	err = json.Unmarshal(b, &v)
	if err == nil && (len(v.Hellos) == 0 || len(v.RequestChecks) == 0 || len(v.Framing) == 0 || len(v.Outputs) == 0 ||
		len(v.Sessions) == 0 || len(v.Requests) == 0 || len(v.Responses) == 0) {
		err = errors.New("vectors are missing")
	}
	return v, err
})

func contract(t *testing.T) vectors {
	t.Helper()
	v, err := loadVectors()
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func codeNamed(t *testing.T, name string) shellv1.ErrorCode {
	t.Helper()
	n, ok := shellv1.ErrorCode_value[name]
	if !ok && name != "" {
		t.Fatal("no error code ", name)
	}
	return shellv1.ErrorCode(n)
}

func fromHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func fromJSON[M shellv1.Message](t *testing.T, b []byte, m M) M {
	t.Helper()
	if err := shellv1.UnmarshalJSON(b, m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestContractLimits(t *testing.T) {
	want := map[string]int{"hello_frame": MaxHelloBytes, "request_frame": MaxRequestBytes, "response_frame": MaxResponseBytes,
		"output_chunk": MaxOutputChunk, "request_id": MaxRequestID}
	got := contract(t).Limits
	for name, n := range want {
		if got[name] != n {
			t.Errorf("%s is %d, not %d", name, got[name], n)
		}
	}
	if len(got) != len(want) {
		t.Errorf("limits: %v", got)
	}
}

func TestContractMessages(t *testing.T) {
	v := contract(t)
	check := func(c vectorMessage, m, read shellv1.Message) {
		fromJSON(t, c.Body, m)
		var b bytes.Buffer
		if err := WriteMessage(&b, MaxResponseBytes, m); err != nil {
			t.Fatal(err)
		}
		if got := hex.EncodeToString(b.Bytes()[4:]); got != c.BinaryHex {
			t.Errorf("%s: wrote %s, want %s", c.ID, got, c.BinaryHex)
		}
		if err := ReadMessage(&b, MaxResponseBytes, read); err != nil || !shellv1.Equal(m, read) {
			t.Errorf("%s: read %v, %v; want %v", c.ID, read, err, m)
		}
	}
	for _, c := range v.Requests {
		r := &shellv1.Request{}
		check(c, r, &shellv1.Request{})
		if err := problem(r, r.GetSessionGeneration(), maxCommand); err != nil {
			t.Errorf("%s: %v", c.ID, err)
		}
	}
	for _, c := range v.Responses {
		check(c, &shellv1.Response{}, &shellv1.Response{})
	}
	for _, c := range v.Hellos {
		h := &shellv1.Hello{}
		check(c.vectorMessage, h, &shellv1.Hello{})
		got, err := AcceptHello(h)
		if (err == nil) != c.Accepted {
			t.Errorf("%s: %v", c.ID, err)
		}
		if c.Limits != nil && got != (Limits{c.Limits.Request, c.Limits.Response, c.Limits.Command, c.Limits.OutputChunk}) {
			t.Errorf("%s: limits %+v, want %+v", c.ID, got, *c.Limits)
		}
	}
}

func TestContractRequestChecks(t *testing.T) {
	for _, c := range contract(t).RequestChecks {
		var got shellv1.ErrorCode
		if err := problem(fromJSON(t, c.Body, &shellv1.Request{}), 7, 16); err != nil {
			got = err.Code
			if !err.NotExecuted {
				t.Errorf("%s: a refused request may have done something", c.ID)
			}
		}
		if want := codeNamed(t, c.Code); got != want {
			t.Errorf("%s: %v, want %v", c.ID, got, want)
		}
	}
}

// reads gives each part to a Read of its own.
type reads [][]byte

func (r *reads) Read(p []byte) (int, error) {
	for len(*r) > 0 && len((*r)[0]) == 0 {
		*r = (*r)[1:]
	}
	if len(*r) == 0 {
		return 0, io.EOF
	}
	n := copy(p, (*r)[0])
	(*r)[0] = (*r)[0][n:]
	return n, nil
}

func TestContractFraming(t *testing.T) {
	limits := map[string]uint32{"hello": MaxHelloBytes, "request": MaxRequestBytes, "response": MaxResponseBytes}
	for _, c := range contract(t).Framing {
		var parts reads
		for _, r := range c.Reads {
			parts = append(parts, fromHex(t, r))
		}
		whole := bytes.Join(parts, nil)
		for name, r := range map[string]io.Reader{"as given": &parts, "byte by byte": iotest.OneByteReader(bytes.NewReader(whole)), "at once": bytes.NewReader(whole)} {
			got := []string{}
			var err error
			for err == nil {
				var b []byte
				if b, err = readFrame(r, limits[c.Frame]); err == nil {
					got = append(got, hex.EncodeToString(b))
				}
			}
			var code shellv1.ErrorCode
			switch {
			case errors.Is(err, ErrFrameTooLarge):
				code = shellv1.CodeFrameTooLarge
			case errors.Is(err, ErrEmptyFrame):
				code = shellv1.CodeInvalidRequest
			}
			if !slices.Equal(got, c.Messages) || code != codeNamed(t, c.Error) || errors.Is(err, io.ErrUnexpectedEOF) != c.Incomplete {
				t.Errorf("%s, %s: %d messages and %v; want %d, %q, incomplete %v", c.ID, name, len(got), err, len(c.Messages), c.Error, c.Incomplete)
			}
		}
	}
}

func TestContractOutputs(t *testing.T) {
	for _, c := range contract(t).Outputs {
		check, got := outputs{limit: c.MaxOutputChunkBytes}, "accepted"
		var out, errs []byte
		for _, raw := range c.Chunks {
			k := fromJSON(t, raw, &shellv1.OutputChunk{})
			if check.accept(k) != nil {
				got = "refused"
				break
			}
			if k.GetStream() == shellv1.Stderr {
				errs = append(errs, k.GetData()...)
			} else {
				out = append(out, k.GetData()...)
			}
		}
		if got != c.Result || got == "accepted" && (hex.EncodeToString(out) != c.StdoutHex || hex.EncodeToString(errs) != c.StderrHex) {
			t.Errorf("%s: %s, %x, %x; want %s, %s, %s", c.ID, got, out, errs, c.Result, c.StdoutHex, c.StderrHex)
		}
	}
}

// stepRunner runs nothing. Each command takes the steps of a vector.
type stepRunner struct {
	steps   chan vectorStep
	took    chan struct{}
	started []string
}

func (r *stepRunner) Run(ctx context.Context, c Command, started func(), output Output) (Result, error) {
	select {
	case <-ctx.Done():
		return Result{}, refuse(shellv1.CodeExecFailed, "")
	case s := <-r.steps:
		if s.Error != "" {
			r.took <- struct{}{}
			return Result{}, refuse(shellv1.ErrorCode(shellv1.ErrorCode_value[s.Error]), "")
		}
		r.started = append(r.started, c.Text)
		started()
		r.took <- struct{}{}
	}
	for done := ctx.Done(); ; {
		select {
		case <-done:
			if context.Cause(ctx) != errTimedOut {
				return Result{Killed: true}, nil
			}
			done = nil // the vector says when it is over
		case s := <-r.steps:
			r.took <- struct{}{}
			switch s.Op {
			case "output":
				_ = output(shellv1.OutputStream(shellv1.OutputStream_value[s.Stream]), s.Data)
			case "lose":
				return Result{}, &Error{Code: shellv1.ErrorCode(shellv1.ErrorCode_value[s.Error])}
			case "complete":
				w := &shellv1.ExecResult{}
				if err := shellv1.UnmarshalJSON(s.Result, w); err != nil {
					return Result{}, err
				}
				if w.GetTimedOut() {
					<-ctx.Done()
				}
				return Result{ExitCode: w.ExitCode, Signal: w.GetSignal(), Killed: w.GetTimedOut()}, nil
			}
		}
	}
}

// comparable is an answer without what the vectors leave out.
func comparable(r *shellv1.Response) *shellv1.Response {
	if e := r.GetError(); e != nil {
		e.Message = ""
	}
	if e := r.GetExecResult(); e != nil {
		e.DurationMs = 0
	}
	return r
}

func TestContractSessions(t *testing.T) {
	for _, c := range contract(t).Sessions {
		t.Run(c.ID, func(t *testing.T) {
			t.Parallel()
			runner := &stepRunner{steps: make(chan vectorStep), took: make(chan struct{})}
			var session *Session
			var agent net.Conn
			var over chan error
			var generation uint64
			open, running, waiting := false, false, 0
			commands := map[string]string{}
			step := func(s vectorStep) {
				select {
				case runner.steps <- s:
					<-runner.took
				case <-time.After(10 * time.Second):
					t.Fatalf("no command takes %s", s.Op)
				}
			}
			for i, s := range c.Steps {
				if s.Op == "stop" || s.Op == "close_target" {
					eventually(t, "the last request", func() bool {
						session.mu.Lock()
						defer session.mu.Unlock()
						return len(session.waiting) == waiting
					})
				}
				switch s.Op {
				case "open":
					var conn net.Conn
					agent, conn = net.Pipe()
					t.Cleanup(func() { agent.Close() })
					_ = agent.SetDeadline(time.Now().Add(20 * time.Second))
					generation = s.SessionGeneration
					session = NewSession(conn, generation, Posix, runner)
					session.maxWaiting = c.MaxWaiting
					over = make(chan error, 1)
					go func(s *Session) { over <- s.Serve(t.Context()) }(session)
					if err := ReadMessage(agent, MaxHelloBytes, &shellv1.Hello{}); err != nil {
						t.Fatal(err)
					}
					open, running, waiting = true, false, 0
				case "request":
					r := fromJSON(t, s.Request, &shellv1.Request{})
					if e := r.GetExec(); e != nil {
						commands[r.GetRequestId()] = e.GetCommand()
						// Only the step that ends it says that it timed out.
						if i == 1 && slices.ContainsFunc(c.Steps, func(s vectorStep) bool { return bytes.Contains(s.Result, []byte("timed_out")) }) {
							e.TimeoutMs = 1
						}
						waiting++ // unless its answer is an error
					}
					if err := WriteMessage(agent, MaxRequestBytes, r); err != nil && open {
						t.Fatal(err)
					}
				case "start":
					if open && !running && waiting > 0 {
						step(s)
						waiting--
						running = s.Error == ""
					}
				case "output", "complete", "lose":
					step(s)
				case "stop":
					session.End(shellv1.CodeCancelled)
				case "close_target":
					session.End(shellv1.CodeTargetClosed)
				case "disconnect":
					agent.Close()
					<-over
					open = false
				}
				for _, raw := range s.Sends {
					want, got := comparable(fromJSON(t, raw, &shellv1.Response{})), &shellv1.Response{}
					if err := ReadMessage(agent, MaxResponseBytes, got); err != nil {
						t.Fatalf("step %d, %s: %v", i, s.Op, err)
					}
					if !shellv1.Equal(comparable(got), want) {
						t.Fatalf("step %d, %s: sent %v, want %v", i, s.Op, got, want)
					}
					switch {
					case want.GetRequestId() == "":
						open = false
					case want.GetExecResult() != nil, s.Op == "lose" && want.GetError() != nil:
						running = false
					case want.GetError() != nil && s.Op == "request":
						waiting--
					}
				}
			}
			if open != c.Open {
				t.Errorf("open: %v", open)
			}
			if c.Open {
				// Nothing else was sent.
				got := &shellv1.Response{}
				ask := &shellv1.Request{RequestId: "last", SessionGeneration: generation, Payload: &shellv1.RequestGetCapabilities{GetCapabilities: &shellv1.GetCapabilities{}}}
				if err := errors.Join(WriteMessage(agent, MaxRequestBytes, ask), ReadMessage(agent, MaxResponseBytes, got)); err != nil || got.GetRequestId() != "last" {
					t.Errorf("sent %v, %v", got, err)
				}
				agent.Close()
				<-over
			} else if n, err := agent.Read(make([]byte, 1)); err == nil {
				t.Errorf("sent %d bytes more", n)
			}
			want := []string{}
			for _, id := range c.Started {
				want = append(want, commands[id])
			}
			if !slices.Equal(runner.started, want) {
				t.Errorf("started %q, want %q", runner.started, want)
			}
		})
	}
}
