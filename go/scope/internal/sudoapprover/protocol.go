// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"time"
	"unicode/utf8"
)

// What travels over the socket, one JSON object per line. Between the service and WorkFort
// these are the workfort.scope.v1 types from Work-Fort/Proto. The messages between the
// service and its own wrapper are defined here: both ship in one package and nothing else
// speaks them.

const (
	// maxLine is the longest line either side reads. Room for the largest script and command
	// when JSON writes every byte as six, such as \u0001, and for such a request in Base64.
	maxLine = 12 * 1024 * 1024
	// maxScript is the largest script. A longer one is refused, never cut off.
	maxScript     = 1024 * 1024
	scriptTooLong = "larger than 1 MiB: split the change into several smaller scripts and request each one"
	// maxDetails is the most that a preparation may print. More is refused, never cut off.
	maxDetails = 1024 * 1024
	// maxArgv is the largest command, all arguments together.
	maxArgv = 64 * 1024
)

// Submit is a request for one command.
type Submit struct {
	// Argv is the command, or with Script the script's arguments.
	Argv          []string `json:"argv"`
	Cwd           string   `json:"cwd"`
	Script        *string  `json:"script,omitempty"`
	NotifyAgentID *string  `json:"notify_agent_id,omitempty"`
}

const (
	stdout = "stdout"
	stderr = "stderr"
)

// request is what the wrapper asks. It sends one at a time and reads one reply. Type says
// which of the fields count: submit, status, output, cancel, job_start, job_list, job_runs
// or job_switch.
type request struct {
	Type string
	Submit
	ID      string
	Wait    bool
	Stream  string
	Offset  uint64
	Job     string
	OneJob  *string // job_runs: of this job only.
	Inputs  map[string]string
	Enabled bool
}

// MarshalJSON writes the fields that the type has.
func (r request) MarshalJSON() ([]byte, error) {
	m := map[string]any{"type": r.Type}
	switch r.Type {
	case "submit":
		m["argv"], m["cwd"] = nonNil(r.Argv), r.Cwd
		if r.Script != nil {
			m["script"] = r.Script
		}
	case "status":
		m["id"], m["wait"] = r.ID, r.Wait
	case "output":
		m["id"], m["stream"], m["offset"] = r.ID, r.Stream, r.Offset
	case "cancel":
		m["id"] = r.ID
	case "job_start":
		m["job"], m["inputs"] = r.Job, r.Inputs
		if r.Inputs == nil {
			m["inputs"] = map[string]string{}
		}
	case "job_runs":
		m["job"] = r.OneJob
	case "job_switch":
		m["job"], m["enabled"] = r.Job, r.Enabled
	}
	if r.NotifyAgentID != nil {
		m["notify_agent_id"] = r.NotifyAgentID
	}
	return encode(m)
}

// fields reads a JSON object strictly, unlike encoding/json: names count exactly, and text
// that would be changed, a name that comes twice or null for a value is an error. Unknown
// names are ignored.
type fields struct {
	in  map[string]json.RawMessage
	err error
}

func parseFields(line []byte) (*fields, error) {
	if err := checkText(line); err != nil {
		return nil, err
	}
	d := json.NewDecoder(bytes.NewReader(line))
	if t, err := d.Token(); err != nil {
		return nil, err
	} else if t != json.Delim('{') {
		return nil, errors.New("not a JSON object")
	}
	f := &fields{in: map[string]json.RawMessage{}}
	for d.More() {
		t, err := d.Token()
		if err != nil {
			return nil, err
		}
		name := t.(string) // Anything else is an error of Token.
		if _, twice := f.in[name]; twice {
			return nil, fmt.Errorf("duplicate field `%s`", name)
		}
		var value json.RawMessage
		if err := d.Decode(&value); err != nil {
			return nil, err
		}
		f.in[name] = value
	}
	if _, err := d.Token(); err != nil {
		return nil, err
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, errors.New("trailing characters")
	}
	return f, nil
}

// checkText finds text that encoding/json would silently replace.
func checkText(line []byte) error {
	if !utf8.Valid(line) {
		return errors.New("not valid UTF-8")
	}
	unit := func(at int) uint64 { // of \uXXXX there. 0: something else.
		if at+6 > len(line) || line[at] != '\\' || line[at+1] != 'u' {
			return 0
		}
		n, _ := strconv.ParseUint(string(line[at+2:at+6]), 16, 16)
		return n
	}
	for i := 0; i < len(line); i++ {
		if line[i] != '\\' {
			continue
		}
		switch u := unit(i); {
		case u >= 0xd800 && u < 0xdc00:
			if low := unit(i + 6); low < 0xdc00 || low > 0xdfff {
				return errors.New("lone surrogate in a text")
			}
			i += 11
		case u >= 0xdc00 && u <= 0xdfff:
			return errors.New("lone surrogate in a text")
		default:
			i++ // The escaped character.
		}
	}
	return nil
}

func field[V any](f *fields, name string, required bool) (v V) {
	raw, there := f.in[name]
	null := there && string(raw) == "null"
	switch {
	case f.err != nil:
	case !there && required:
		f.err = fmt.Errorf("missing field `%s`", name)
	case null && required:
		f.err = fmt.Errorf("%s is null", name)
	case there && !null:
		if err := json.Unmarshal(raw, &v); err != nil {
			f.err = fmt.Errorf("%s: %w", name, err)
		}
	}
	return v
}

func (f *fields) text(name string) string { return field[string](f, name, true) }

func parseRequest(line []byte) (r request, err error) {
	f, err := parseFields(line)
	if err != nil {
		return r, err
	}
	// Has a default, but isn't an Option there.
	defaulted := func(name string) bool { _, there := f.in[name]; return there }
	switch r.Type = f.text("type"); r.Type {
	case "submit":
		for _, a := range field[[]*string](f, "argv", true) {
			if a == nil {
				return r, errors.New("argv has a null")
			}
			r.Argv = append(r.Argv, *a)
		}
		r.Cwd = f.text("cwd")
		r.Script, r.NotifyAgentID = field[*string](f, "script", false), field[*string](f, "notify_agent_id", false)
	case "status":
		r.ID, r.Wait = f.text("id"), field[bool](f, "wait", defaulted("wait"))
	case "output":
		r.ID, r.Stream, r.Offset = f.text("id"), f.text("stream"), field[uint64](f, "offset", true)
		if f.err == nil && r.Stream != stdout && r.Stream != stderr {
			f.err = fmt.Errorf("unknown stream %q", r.Stream)
		}
	case "cancel":
		r.ID = f.text("id")
	case "job_start":
		r.Job, r.Inputs = f.text("job"), map[string]string{}
		for name, v := range field[map[string]*string](f, "inputs", defaulted("inputs")) {
			if v == nil {
				return r, fmt.Errorf("the input %s is null", name)
			}
			r.Inputs[name] = *v
		}
		r.NotifyAgentID = field[*string](f, "notify_agent_id", false)
	case "job_list":
	case "job_runs":
		r.OneJob = field[*string](f, "job", false)
	case "job_switch":
		r.Job, r.Enabled = f.text("job"), field[bool](f, "enabled", true)
	default:
		if f.err == nil {
			f.err = fmt.Errorf("unknown message type %q", r.Type)
		}
	}
	return r, f.err
}

// The replies to the wrapper.
type (
	submittedReply struct {
		Type string `json:"type"`
		ID   string `json:"id"`
		// Existing: an identical request was already open; this is its ID.
		Existing bool `json:"existing"`
	}
	statusReply struct {
		Type string `json:"type"`
		Status
	}
	outputReply struct {
		Type string `json:"type"`
		Data []byte `json:"data"` // Base64: commands may print anything.
	}
	startedReply struct {
		Type string `json:"type"`
		ID   string `json:"id"`   // of the run
		Asks bool   `json:"asks"` // An admin has to approve it first.
	}
	jobListReply struct {
		Type string    `json:"type"`
		Jobs []JobInfo `json:"jobs"`
	}
	jobRunsReply struct {
		Type string   `json:"type"`
		Runs []JobRun `json:"runs"` // Newest first.
	}
	switchedReply struct {
		Type string `json:"type"`
	}
	errorReply struct {
		Type    string `json:"type"`
		ID      string `json:"id"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}
)

// Status is where a request stands, for the account that made it.
type Status struct {
	ID string `json:"id"`
	// State is open, running, completed, denied, expired, cancelled or not_run; for a job's
	// run a stage or a result.
	State    string `json:"state"`
	ExitCode *int32 `json:"exit_code,omitempty"`
	// Reason is why the command didn't run, or why there is no exit code.
	Reason     *string `json:"reason,omitempty"`
	AnsweredBy *string `json:"answered_by,omitempty"`
}

func (s Status) ended() bool {
	return s.State != stagePreparing && s.State != stageOpen && s.State != stageRunning
}

// JobState says whether a job is on.
type JobState struct {
	Enabled bool `json:"enabled"`
	// Nonce is random, and new each time the job is switched, installed or changed.
	Nonce     string    `json:"nonce"`
	UpdatedAt time.Time `json:"updated_at"`
}

// JobInfo is a job as the wrapper lists it.
type JobInfo struct {
	Name string `json:"name"`
	// Running is the ID of the run in progress, also of one that waits for an admin.
	Running    *string     `json:"running"`
	Stage      *string     `json:"stage,omitempty"`
	State      *JobState   `json:"state"`
	Definition *Definition `json:"definition"`
	// Error is why the job can't be started.
	Error *string `json:"error"`
}

// The stages of a run that hasn't ended.
const (
	stagePreparing = "preparing"
	stageOpen      = "open" // Waiting for an admin's answer.
	stageRunning   = "running"
)

// The results of a run. The last three are for jobs that ask every time.
const (
	runCompleted = "completed" // It ended by itself; the exit code says how.
	runTimedOut  = "timed_out"
	runNotRun    = "not_run"
	runUnknown   = "unknown"
	runDenied    = "denied"
	runExpired   = "expired"
	runCancelled = "cancelled"
)

// JobRun is one run of a job. Its inputs are never secrets.
type JobRun struct {
	ID        string            `json:"id"`
	Job       string            `json:"job"`
	Account   string            `json:"account"` // Who started it.
	Inputs    map[string]string `json:"inputs"`
	StartedAt time.Time         `json:"started_at"`
	EndedAt   *time.Time        `json:"ended_at"`
	Stage     string            `json:"stage"`
	Result    *string           `json:"result,omitempty"` // nil until it has ended.
	ExitCode  *int32            `json:"exit_code"`
	Reason    *string           `json:"reason"`
}

// encode writes JSON without the escapes that are for HTML.
func encode(v any) ([]byte, error) {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), nil
}

// encodePretty is for files that a person may read.
func encodePretty(v any) ([]byte, error) {
	compact, err := encode(v)
	if err != nil {
		return nil, err
	}
	var b bytes.Buffer
	err = json.Indent(&b, compact, "", "  ")
	return b.Bytes(), err
}

func nonNil(list []string) []string {
	if list == nil {
		return []string{}
	}
	return list
}

var errLine = errors.New("incomplete or too long line")

// readLine reads one line. io.EOF at the end; another error for a line that is too long.
func readLine(r *bufio.Reader) ([]byte, error) {
	var line []byte
	for {
		part, err := r.ReadSlice('\n')
		if len(line)+len(part) > maxLine {
			return nil, errLine
		}
		line = append(line, part...)
		switch {
		case err == nil:
			return line[:len(line)-1], nil
		case errors.Is(err, bufio.ErrBufferFull):
		case errors.Is(err, io.EOF) && len(line) > 0:
			return nil, errLine
		default:
			return nil, err
		}
	}
}
