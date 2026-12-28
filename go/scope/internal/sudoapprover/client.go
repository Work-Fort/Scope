// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"os"
	"os/user"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"unicode/utf8"
)

// The wrapper that agent accounts run.
//
// It needs no rights of its own: the service sees who runs it. Started through sudo, it first
// becomes the account that called sudo again.

const clientUsage = `Asks an admin of this machine to approve one command that runs as root.

Usage:
  workfort-sudo-approve [options] COMMAND [ARGUMENT...]
  workfort-sudo-approve [options] --script FILE [ARGUMENT...]
      Make a request, print its ID and return at once. The command runs once
      an admin approves it, without a terminal and with a clean environment.
      With --script the service runs its own copy of FILE, of at most 1 MiB.
      The command runs in the current folder. If that doesn't matter, run this
      from /: in a folder that others can change, such as your home, the admin
      gets a warning and can't approve on the notification.
      Never put a password, token or key in a command or script, nor anything
      that prints one: requests are logged, and may be stored in Flow.
  workfort-sudo-approve --wait ID     wait for the end, print the output
  workfort-sudo-approve --output ID   print the output so far
  workfort-sudo-approve --status ID   print where the request stands, as JSON
  workfort-sudo-approve --cancel ID   withdraw the request
  workfort-sudo-approve --jobs        list the approved jobs you may start
  workfort-sudo-approve --start-job NAME [INPUT=VALUE...]
      Start an approved job at once, without asking, and print the ID of the
      run. --wait, --output and --status take that ID too. A job that asks
      every time first prepares a preview and then waits for an admin; --cancel
      withdraws it.
  workfort-sudo-approve --job-runs    list your latest runs of jobs

Options:
  --notify-agent ID   the Hive agent that WorkFort wakes at the end. With
                      --start-job, put it first; the job must ask every time
  --socket PATH       the service's socket, instead of the configured one

--wait and --output exit with the command's exit code; with 125 if the command
didn't run or its exit code is unknown; with 124 if a job ran out of time;
--output with 75 if it hasn't ended.`

const (
	exitNotRun   = 125 // The command didn't run, or how it ended is unknown.
	exitTimedOut = 124 // A job was stopped because its time was up, as with timeout.
	exitNotYet   = 75  // Not ended yet.
)

// asks is what the wrapper was started for: an option such as --wait without its dashes, or
// "submit" or "help".
type asks struct {
	action string
	id     string // Of wait, output, status and cancel; the job of start-job.
	script *string
	argv   []string
	notify *string
	inputs map[string]string
	socket string
}

func parseInputs(args []string) (map[string]string, error) {
	inputs := map[string]string{}
	for _, arg := range args {
		name, value, ok := strings.Cut(arg, "=")
		if !ok {
			return nil, fmt.Errorf("%q is not INPUT=VALUE; options go before --start-job", arg)
		}
		if _, twice := inputs[name]; twice {
			return nil, fmt.Errorf("the input %s is given twice", name)
		}
		inputs[name] = value
	}
	return inputs, nil
}

func parseArgs(args []string) (a asks, err error) {
	for _, arg := range args {
		// Never passed on in a changed form: refused.
		if !utf8.ValidString(arg) {
			return a, fmt.Errorf("%q is not valid UTF-8", arg)
		}
	}
	for len(args) > 0 && strings.HasPrefix(args[0], "-") {
		option := args[0]
		args = args[1:]
		if option == "--" {
			break
		}
		name := strings.TrimPrefix(option, "--")
		switch option {
		case "--help", "-h":
			return asks{action: "help"}, nil
		case "--jobs", "--job-runs":
			if a.action != "" {
				return a, fmt.Errorf("%s can't be combined", option)
			}
			a.action = name
			continue
		case "--wait", "--output", "--status", "--cancel", "--script", "--notify-agent", "--socket", "--start-job":
		default:
			return a, fmt.Errorf("unknown option %s", option)
		}
		if len(args) == 0 {
			return a, fmt.Errorf("%s needs a value", option)
		}
		value := args[0]
		args = args[1:]
		switch option {
		case "--notify-agent":
			a.notify = &value
			continue
		case "--socket":
			a.socket = value
			continue
		case "--script":
			a.script = &value
		case "--start-job":
			if a.inputs, err = parseInputs(args); err != nil {
				return a, err
			}
			if a.action != "" {
				return a, errors.New("--start-job can't be combined with this option")
			}
			a.action, a.id = name, value
			return a, nil
		default:
			if a.action != "" {
				return a, fmt.Errorf("%s can't be combined", option)
			}
			a.action, a.id = name, value
			continue
		}
		break // What follows belongs to the script.
	}
	a.argv = nonNil(args)
	switch {
	case a.action != "":
		if len(a.argv) > 0 || a.script != nil || a.notify != nil {
			return a, errors.New("this option can't be combined with a command")
		}
	case len(a.argv) == 0 && a.script == nil:
		return a, errors.New("no command given")
	default:
		a.action = "submit"
	}
	return a, nil
}

// becomeCaller gives up root when started through sudo, before anything else is touched.
func becomeCaller() error {
	if os.Geteuid() != 0 {
		return nil
	}
	uid, err := strconv.ParseUint(os.Getenv("SUDO_UID"), 10, 32)
	if err != nil {
		return nil // Really root. The service refuses that with an explanation.
	}
	fail := func(err error) error { return fmt.Errorf("can't become the calling account: %w", err) }
	if !nss {
		return fail(errNoNSS)
	}
	u, err := user.LookupId(strconv.FormatUint(uid, 10))
	var none user.UnknownUserIdError
	if errors.As(err, &none) {
		return errors.New("the calling account doesn't exist")
	}
	if err != nil {
		return fail(err)
	}
	gid, err := strconv.ParseUint(u.Gid, 10, 32)
	if err != nil {
		return fail(err)
	}
	names, err := u.GroupIds()
	if err != nil {
		return fail(err)
	}
	groups := []int{int(gid)}
	for _, name := range names {
		g, err := strconv.ParseUint(name, 10, 32)
		if err != nil {
			return fail(err)
		}
		if g != gid {
			groups = append(groups, int(g))
		}
	}
	// Those of package syscall are for all threads.
	if err := syscall.Setgroups(groups); err != nil {
		return fail(err)
	}
	if err := syscall.Setresgid(int(gid), int(gid), int(gid)); err != nil {
		return fail(err)
	}
	if err := syscall.Setresuid(int(uid), int(uid), int(uid)); err != nil {
		return fail(err)
	}
	return nil
}

type connection struct {
	c net.Conn
	r *bufio.Reader
}

func dial(socket string) (*connection, error) {
	if socket == "" {
		c, err := LoadConfig(DefaultConfig, 0)
		if err != nil {
			return nil, err
		}
		socket = c.SocketPath
	}
	c, err := net.Dial("unix", socket)
	if err != nil {
		var call *os.SyscallError
		if errors.As(err, &call) {
			err = call.Err
		}
		return nil, fmt.Errorf("the approval service can't be reached at %s: %w", socket, err)
	}
	return &connection{c, bufio.NewReader(c)}, nil
}

// ask sends a request and reads its reply, which must be of this type.
func (c *connection) ask(r request, kind string, reply any) error {
	lost := func(err error) error { return fmt.Errorf("the connection to the approval service failed: %w", err) }
	b, err := encode(r)
	if err != nil {
		return err
	}
	if _, err := c.c.Write(append(b, '\n')); err != nil {
		return lost(err)
	}
	replies := []string{"submitted", "status", "output", "job_started", "job_list", "job_runs", "job_switched"}
	for {
		line, err := readLine(c.r)
		if errors.Is(err, io.EOF) {
			return errors.New("the approval service closed the connection")
		}
		if err != nil {
			return lost(err)
		}
		var no errorReply
		// An admin's connection also gets messages meant for WorkFort.
		if json.Unmarshal(line, &no) != nil {
			continue
		}
		switch {
		case no.Type == "error":
			return fmt.Errorf("%s (%s)", no.Message, no.Code)
		case no.Type == kind:
			return json.Unmarshal(line, reply)
		case slices.Contains(replies, no.Type):
			return fmt.Errorf("unexpected reply: %s", no.Type)
		}
	}
}

func (c *connection) status(kind, id string, wait bool) (Status, error) {
	var reply statusReply
	err := c.ask(request{Type: kind, ID: id, Wait: wait}, "status", &reply)
	return reply.Status, err
}

func (c *connection) copyOutput(id, stream string, to io.Writer) error {
	for offset := uint64(0); ; {
		var reply outputReply
		if err := c.ask(request{Type: "output", ID: id, Stream: stream, Offset: offset}, "output", &reply); err != nil {
			return err
		}
		if len(reply.Data) == 0 {
			return nil
		}
		if _, err := to.Write(reply.Data); err != nil {
			return err
		}
		offset += uint64(len(reply.Data))
	}
}

func readScript(path string) (*string, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, at(path, err)
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxScript+1))
	switch {
	case err != nil:
		return nil, at(path, err)
	case len(data) > maxScript:
		return nil, fmt.Errorf("%s: %s", path, scriptTooLong)
	case !utf8.Valid(data):
		return nil, fmt.Errorf("%s: not valid UTF-8", path)
	}
	text := string(data)
	return &text, nil
}

// report prints the output and what became of the request, and returns the exit code.
func (c *connection) report(s Status) (int, error) {
	if err := c.copyOutput(s.ID, stdout, os.Stdout); err != nil {
		return 0, err
	}
	if err := c.copyOutput(s.ID, stderr, os.Stderr); err != nil {
		return 0, err
	}
	if s.ended() && s.ExitCode != nil {
		return int(*s.ExitCode), nil
	}
	text := "workfort-sudo-approve: the request is " + s.State
	if s.State == runDenied && s.AnsweredBy != nil {
		text += " by " + *s.AnsweredBy
	}
	if s.Reason != nil {
		text += ": " + *s.Reason
	}
	fmt.Fprintln(os.Stderr, text)
	switch {
	case s.State == runTimedOut:
		return exitTimedOut, nil
	case s.ended():
		return exitNotRun, nil
	}
	return exitNotYet, nil
}

// visible is text for a terminal: characters that don't show, or that change how the text
// around them shows, are written out.
func visible(text string) string {
	var shown strings.Builder
	for _, c := range text {
		if hidden(c) {
			fmt.Fprintf(&shown, `\u{%x}`, c)
		} else {
			shown.WriteRune(c)
		}
	}
	return shown.String()
}

func stageText(stage string) string {
	switch stage {
	case stagePreparing:
		return "being prepared"
	case stageOpen:
		return "waiting for an admin"
	}
	return "running"
}

func describeJob(info JobInfo) string {
	stage := stageRunning
	if info.Stage != nil {
		stage = *info.Stage
	}
	state := "on"
	switch off := info.State != nil && !info.State.Enabled; {
	case info.Error != nil:
		state = "broken"
	case off && info.Running != nil && stage == stageRunning:
		state = "off, still running"
	case off:
		state = "off"
	case info.Running != nil:
		state = stageText(stage)
	}
	lines := []string{fmt.Sprintf("%s (%s)", info.Name, state)}
	if info.Error != nil {
		lines = append(lines, "  "+*info.Error)
	}
	if d := info.Definition; d != nil {
		lines = append(lines, "  "+d.Description, "  runs: "+template(d.Executable, d.Args))
		if d.AskEveryTime {
			lines = append(lines, "  an admin approves each run")
		}
		if p := d.Preparation; p != nil {
			lines = append(lines, fmt.Sprintf("  prepared by: %s as %s", template(p.Executable, p.Args), p.Account))
		}
		lines = append(lines, "  started by: "+strings.Join(d.Accounts, ", "))
		for _, name := range slices.Sorted(maps.Keys(d.Inputs)) {
			in, allowed, text := d.Inputs[name], "", ""
			if in.Choices != nil {
				allowed = "one of " + strings.Join(in.Choices, ", ")
			} else if in.Pattern != nil {
				allowed = "matches " + *in.Pattern
			}
			if in.Description != nil {
				text = *in.Description
			}
			lines = append(lines, strings.TrimRight(fmt.Sprintf("  %s: %s  %s", name, allowed, text), " "))
		}
	}
	for i := range lines {
		lines[i] = visible(lines[i])
	}
	return strings.Join(lines, "\n")
}

func template(executable string, args []Arg) string {
	text := executable
	for _, a := range args {
		switch {
		case a.SavedPlan:
			text += " <the saved plan>"
		case a.Input != "":
			text += " <" + a.Input + ">"
		default:
			text += fmt.Sprintf(" %q", a.Fixed)
		}
	}
	return text
}

func describeRun(r JobRun) string {
	result := stageText(r.Stage)
	if r.Result != nil {
		result = strings.ReplaceAll(*r.Result, "_", " ")
		if r.ExitCode != nil {
			result = fmt.Sprintf("exit code %d", *r.ExitCode)
		}
	}
	text := strings.Join([]string{r.StartedAt.UTC().Format("2006-01-02T15:04:05Z"), r.ID, r.Job, r.Account, result}, "  ")
	for _, name := range slices.Sorted(maps.Keys(r.Inputs)) {
		text += fmt.Sprintf("  %s=%q", name, r.Inputs[name])
	}
	return visible(text)
}

func (c *connection) printJobs(none string) error {
	var reply jobListReply
	if err := c.ask(request{Type: "job_list"}, "job_list", &reply); err != nil {
		return err
	}
	for _, info := range reply.Jobs {
		fmt.Println(describeJob(info))
	}
	if len(reply.Jobs) == 0 {
		fmt.Fprintln(os.Stderr, none)
	}
	return nil
}

func (c *connection) printRuns(job *string) error {
	var reply jobRunsReply
	if err := c.ask(request{Type: "job_runs", OneJob: job}, "job_runs", &reply); err != nil {
		return err
	}
	for _, r := range reply.Runs {
		fmt.Println(describeRun(r))
	}
	if len(reply.Runs) == 0 {
		fmt.Fprintln(os.Stderr, "There are no runs")
	}
	return nil
}

// PrintJobs lists all jobs, for the command of the service itself.
func PrintJobs(socket string) error {
	c, err := dial(socket)
	if err != nil {
		return err
	}
	return c.printJobs("There are no jobs")
}

// PrintRuns lists the latest runs, of one job or of all.
func PrintRuns(socket string, job *string) error {
	c, err := dial(socket)
	if err != nil {
		return err
	}
	return c.printRuns(job)
}

// SwitchJob switches a job on or off.
func SwitchJob(socket, job string, enabled bool) error {
	c, err := dial(socket)
	if err != nil {
		return err
	}
	return c.ask(request{Type: "job_switch", Job: job, Enabled: enabled}, "job_switched", &switchedReply{})
}

// RunClient runs the wrapper and returns its exit code.
func RunClient(args []string) (int, error) {
	if err := becomeCaller(); err != nil {
		return 0, err
	}
	a, err := parseArgs(args)
	if err != nil {
		return 0, err
	}
	if a.action == "help" {
		fmt.Println(clientUsage)
		return 0, nil
	}
	c, err := dial(a.socket)
	if err != nil {
		return 0, err
	}
	defer c.c.Close()
	switch a.action {
	case "submit":
		return 0, c.submit(a)
	case "wait":
		for {
			now, err := c.status("status", a.id, true)
			if err != nil {
				return 0, err
			}
			if now.ended() {
				return c.report(now)
			}
		}
	case "output":
		now, err := c.status("status", a.id, false)
		if err != nil {
			return 0, err
		}
		return c.report(now)
	case "status":
		now, err := c.status("status", a.id, false)
		if err != nil {
			return 0, err
		}
		b, err := encode(now)
		if err != nil {
			return 0, err
		}
		fmt.Println(string(b))
		return 0, nil
	case "cancel":
		_, err := c.status("cancel", a.id, false)
		return 0, err
	case "jobs":
		return 0, c.printJobs("There is no job for you")
	case "job-runs":
		return 0, c.printRuns(nil)
	case "start-job":
		var reply startedReply
		r := request{Type: "job_start", Job: a.id, Inputs: a.inputs}
		r.NotifyAgentID = a.notify
		if err := c.ask(r, "job_started", &reply); err != nil {
			return 0, err
		}
		fmt.Println(reply.ID)
		what := "has started"
		if reply.Asks {
			what = "is being prepared and then waits for an admin"
		}
		fmt.Fprintf(os.Stderr, "The job %s. Get its result with: workfort-sudo-approve --wait %s\n", what, reply.ID)
		return 0, nil
	}
	return 0, fmt.Errorf("unknown action %s", a.action)
}

func (c *connection) submit(a asks) error {
	// As the kernel says it: os.Getwd believes $PWD.
	cwd, err := syscall.Getwd()
	if err != nil {
		return fmt.Errorf("the current folder: %w", err)
	}
	if !utf8.ValidString(cwd) {
		return fmt.Errorf("%q is not valid UTF-8", cwd)
	}
	r := request{Type: "submit", Submit: Submit{Argv: a.argv, Cwd: cwd, NotifyAgentID: a.notify}}
	if a.script != nil {
		if r.Script, err = readScript(*a.script); err != nil {
			return err
		}
	}
	var reply submittedReply
	if err := c.ask(r, "submitted", &reply); err != nil {
		return err
	}
	fmt.Println(reply.ID)
	what := "waits"
	if reply.Existing {
		what = "was already waiting"
	}
	fmt.Fprintf(os.Stderr, "The request %s for an admin. Get its result with: workfort-sudo-approve --wait %s\n", what, reply.ID)
	return nil
}
