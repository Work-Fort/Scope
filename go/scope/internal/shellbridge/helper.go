// SPDX-License-Identifier: Apache-2.0

package shellbridge

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

// The helper runs commands as the account HelperUser. It is this program, installed by an
// admin (install_*.go) and started by the system as that account, never as an admin. It
// listens on a Unix socket or a named pipe, and both ends check whom the system says is at
// the other one. One connection is one request, and its end ends the job.
//
// A message is a frame as in the agent's protocol. Its first byte says what it is, and the
// rest is JSON, or output as it is.

// HelperUser is the account.
const HelperUser = "workfort-shell"

const (
	helperVersion = 1
	maxHelper     = 2 << 20 // a command with everything in JSON fits
	// helperAnswer is how long the helper may take to say that it is there, and to end a job.
	helperAnswer = 3 * time.Second
)

const (
	msgRequest = 'q'
	msgKill    = 'k'
	msgInfo    = 'i'
	msgStarted = 's'
	msgStdout  = 'o'
	msgStderr  = 'e'
	msgResult  = 'r'
	msgError   = 'f'
)

type helperRequest struct {
	Version int `json:"version"`
	// Target is a dialect, for Command. Without one the answer is helperInfo.
	Target  string   `json:"target,omitempty"`
	Command *Command `json:"command,omitempty"`
}

type helperInfo struct {
	Version int `json:"version"`
	// Targets are the dialects of the shells that the account has.
	Targets []string `json:"targets"`
}

type helperError struct {
	Code        int32  `json:"code"`
	Message     string `json:"message"`
	NotExecuted bool   `json:"not_executed"`
	NoShell     bool   `json:"no_shell,omitempty"`
}

var (
	// ErrNotSetUp: nobody has installed the helper on this computer.
	ErrNotSetUp = errors.New("the separate account isn't set up")
	// ErrNotAnswering: it is installed, and doesn't work.
	ErrNotAnswering = errors.New("the separate account doesn't answer")
	// ErrUnsafe: what answers isn't the account, or the account has rights that it must not have.
	ErrUnsafe = errors.New("the separate account has other rights than it should")
)

func writeHelper(w io.Writer, kind byte, v any) error {
	b, ok := v.([]byte)
	if !ok && v != nil {
		var err error
		if b, err = json.Marshal(v); err != nil {
			return err
		}
	}
	return writeFrame(w, append([]byte{kind}, b...), maxHelper)
}

func readHelper(r io.Reader) (kind byte, rest []byte, err error) {
	b, err := readFrame(r, maxHelper)
	if err != nil {
		return 0, nil, err
	}
	return b[0], b[1:], nil
}

// ---- The account's side ----

// helperServer serves the owners of the computer's desktop.
type helperServer struct {
	// allowed checks who connected.
	allowed func(net.Conn) error
	// sound checks that this process may run commands now: before each of them.
	sound   func() error
	targets func(context.Context) ([]string, error)
	runner  func(target string) Runner
}

func (h *helperServer) serve(ctx context.Context, l net.Listener) error {
	defer context.AfterFunc(ctx, func() { l.Close() })()
	var connections sync.WaitGroup
	defer connections.Wait()
	jobs, cancel := context.WithCancel(ctx)
	defer cancel()
	for {
		conn, err := l.Accept()
		if ctx.Err() != nil {
			return nil
		}
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return err
			}
			slog.Warn("shell helper: a connection was not accepted", "error", err)
			select {
			case <-ctx.Done():
			case <-time.After(100 * time.Millisecond): // e.g. no file descriptors left
			}
			continue
		}
		connections.Go(func() {
			defer conn.Close()
			if err := h.allowed(conn); err != nil {
				slog.Warn("shell helper: refused a connection", "error", err)
				return
			}
			h.connection(jobs, conn)
		})
	}
}

func (h *helperServer) connection(ctx context.Context, conn net.Conn) {
	_ = conn.SetReadDeadline(time.Now().Add(helperAnswer))
	kind, b, err := readHelper(conn)
	var q helperRequest
	if err != nil || kind != msgRequest || json.Unmarshal(b, &q) != nil {
		return
	}
	_ = conn.SetReadDeadline(time.Time{})
	fail := func(e *Error) {
		_ = writeHelper(conn, msgError, helperError{int32(e.Code), e.Message, e.NotExecuted, e.noShell})
	}
	if q.Version != helperVersion {
		fail(refuse(shellv1.CodeHelperUnavailable, "what runs the commands has another version"))
		return
	}
	if err := h.sound(); err != nil {
		slog.Warn("shell helper: this account may not run commands", "error", err)
		fail(refuse(shellv1.CodeIsolationDenied, "the command can't be isolated as the user chose"))
		return
	}
	if q.Command == nil {
		targets, err := h.targets(ctx)
		if err != nil {
			slog.Warn("shell helper: the shells can't be listed", "error", err)
		}
		_ = writeHelper(conn, msgInfo, helperInfo{helperVersion, targets})
		return
	}

	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		// Anything that comes now means the end of the job, and so does the connection's.
		_, _, err := readHelper(conn)
		cancel()
		if err != nil {
			conn.Close() // for an output that nobody reads
		}
	}()
	var writing sync.Mutex
	send := func(kind byte, v any) error {
		writing.Lock()
		defer writing.Unlock()
		return writeHelper(conn, kind, v)
	}
	result, err := h.runner(q.Target).Run(ctx, *q.Command, func() { _ = send(msgStarted, nil) }, func(stream shellv1.OutputStream, data []byte) error {
		if stream == shellv1.Stderr {
			return send(msgStderr, data)
		}
		return send(msgStdout, data)
	})
	if e := (*Error)(nil); errors.As(err, &e) {
		fail(e)
	} else if err == nil {
		_ = send(msgResult, result)
	}
}

// ---- The desktop's side ----

// Helper is the separate account as the desktop sees it.
type Helper interface {
	// Probe returns the dialects of its shells, or ErrNotSetUp, ErrNotAnswering or ErrUnsafe.
	Probe(ctx context.Context) (targets []string, err error)
	// Runner verifies the helper again for every command.
	Runner(target string) Runner
}

// helperClient connects with dial, which has verified who is at the other end.
type helperClient struct {
	dial func(context.Context) (net.Conn, error)
}

func (h helperClient) Probe(ctx context.Context) ([]string, error) {
	ctx, cancel := context.WithTimeout(ctx, helperAnswer)
	defer cancel()
	conn, err := h.dial(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	defer context.AfterFunc(ctx, func() { conn.Close() })()
	if writeHelper(conn, msgRequest, helperRequest{Version: helperVersion}) != nil {
		return nil, ErrNotAnswering
	}
	kind, b, err := readHelper(conn)
	var info helperInfo
	var refused helperError
	switch {
	case err == nil && kind == msgInfo && json.Unmarshal(b, &info) == nil && info.Version == helperVersion:
		return info.Targets, nil
	case err == nil && kind == msgError && json.Unmarshal(b, &refused) == nil && shellv1.ErrorCode(refused.Code) == shellv1.CodeIsolationDenied:
		return nil, ErrUnsafe
	}
	return nil, ErrNotAnswering
}

func (h helperClient) Runner(target string) Runner { return helperRunner{h, target} }

type helperRunner struct {
	helper helperClient
	target string
}

// helperRefusal is err of dial for the agent.
func helperRefusal(err error) *Error {
	if errors.Is(err, ErrUnsafe) {
		return refuse(shellv1.CodeIsolationDenied, "the command can't be isolated as the user chose")
	}
	return refuse(shellv1.CodeHelperUnavailable, "what runs the commands is not available")
}

func (r helperRunner) Run(ctx context.Context, c Command, started func(), output Output) (Result, error) {
	dialing, cancel := context.WithTimeout(ctx, helperAnswer)
	conn, err := r.helper.dial(dialing)
	cancel()
	if err != nil {
		return Result{}, helperRefusal(err)
	}
	defer conn.Close()
	// From here on the helper may have run it, until it says that it didn't.
	lost := &Error{Code: shellv1.CodeHelperUnavailable, Message: "what runs the commands was lost"}
	if writeHelper(conn, msgRequest, helperRequest{helperVersion, r.target, &c}) != nil {
		return Result{}, lost
	}
	done := make(chan struct{})
	defer close(done)
	defer context.AfterFunc(ctx, func() {
		_ = conn.SetWriteDeadline(time.Now().Add(helperAnswer))
		if writeHelper(conn, msgKill, nil) == nil {
			select {
			case <-done:
				return
			case <-time.After(helperAnswer):
			}
		}
		conn.Close() // which ends the job too
	})()
	running := false
	for {
		kind, b, err := readHelper(conn)
		if err != nil {
			if running && ctx.Err() != nil {
				return Result{Killed: true}, nil
			}
			return Result{}, lost
		}
		switch kind {
		case msgStarted:
			running = true
			started()
		case msgStdout, msgStderr:
			stream := shellv1.Stdout
			if kind == msgStderr {
				stream = shellv1.Stderr
			}
			if !running || len(b) == 0 || len(b) > outputChunk {
				return Result{}, lost
			}
			_ = output(stream, b) // when nobody is there, ctx ends
		case msgResult:
			var result Result
			if !running || json.Unmarshal(b, &result) != nil {
				return Result{}, lost
			}
			return result, nil
		case msgError:
			var e helperError
			if json.Unmarshal(b, &e) != nil {
				return Result{}, lost
			}
			return Result{}, &Error{Code: shellv1.ErrorCode(e.Code), Message: e.Message, NotExecuted: e.NotExecuted && !running, noShell: e.NoShell}
		default:
			return Result{}, lost
		}
	}
}
