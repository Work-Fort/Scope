// SPDX-License-Identifier: Apache-2.0

package shellbridge

import (
	"context"
	"errors"
	"io"
	"math"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

// Command is one command, in the dialect of its shell.
type Command struct {
	Text string            `json:"text"`
	Cwd  string            `json:"cwd,omitempty"`
	Env  map[string]string `json:"env,omitempty"`
}

// Result is how a command ended that started.
type Result struct {
	// ExitCode is nil when a signal ended the shell, or we did.
	ExitCode *int32 `json:"exit_code,omitempty"`
	Signal   string `json:"signal,omitempty"`
	// Killed: it was still running when its context ended, and its job was ended for that.
	Killed bool `json:"killed,omitempty"`
}

// Output takes what a command writes. It blocks while the agent doesn't read.
type Output func(stream shellv1.OutputStream, data []byte) error

// Runner runs commands as managed jobs.
type Runner interface {
	// Run returns when the shell of the command has ended and its output is passed on. Once
	// ctx ends it ends the whole job at once, also while output blocks. It calls started
	// when the command runs. An error is an *Error if the agent may know why.
	Run(ctx context.Context, c Command, started func(), output Output) (Result, error)
}

// What can wait in a session, besides the running command.
const (
	maxWaiting      = 32
	maxWaitingBytes = 1 << 20
)

// endGrace is how long a session that ends tries to say so to an agent that doesn't read.
const endGrace = time.Second

// The causes of a command's end.
var (
	errTimedOut  = errors.New("the time of the command is over")
	errCancelled = errors.New("the command was cancelled")
)

type execution struct {
	id   string
	exec *shellv1.Exec
	size int
	// cancel and cancels are for the running one; cancels are the requests that did it.
	cancel  context.CancelCauseFunc
	cancels []string
}

// Session is one stream, for one agent and one shell.
type Session struct {
	conn       io.ReadWriteCloser
	generation uint64
	dialect    string
	runner     Runner
	// limit of a command, and maxWaiting; lower in tests.
	commandLimit uint32
	maxWaiting   int

	writing sync.Mutex // one frame at a time

	mu      sync.Mutex
	used    map[string]bool // every request_id
	done    map[string]bool // the commands that had their terminal response
	waiting []*execution
	size    int // of waiting
	running *execution
	over    bool
	why     *Error // for the last frame; nil when the stream is gone
	// changed has room for one: something waits, or the session is over.
	changed chan struct{}
}

// NewSession serves nothing yet. generation must be greater than all before it.
func NewSession(conn io.ReadWriteCloser, generation uint64, dialect string, runner Runner) *Session {
	return &Session{conn: conn, generation: generation, dialect: dialect, runner: runner, commandLimit: maxCommand, maxWaiting: maxWaiting,
		used: map[string]bool{}, done: map[string]bool{}, changed: make(chan struct{}, 1)}
}

func capabilities() *shellv1.Capabilities {
	return &shellv1.Capabilities{Capabilities: []shellv1.Capability{shellv1.CapabilityExec}}
}

// Serve runs the agent's commands one after the other until the stream or ctx ends, or End
// is called. No job is left when it returns, and the stream is closed.
func (s *Session) Serve(ctx context.Context) error {
	defer s.conn.Close()
	defer context.AfterFunc(ctx, func() { s.finish(nil) })()
	err := WriteMessage(s.conn, MaxHelloBytes, &shellv1.Hello{ProtocolVersion: ProtocolVersion, SessionGeneration: s.generation,
		Capabilities: capabilities(), MaxFrameBytes: MaxResponseBytes, MaxCommandBytes: s.commandLimit, MaxOutputChunkBytes: outputChunk, Dialect: s.dialect})
	if err != nil {
		return nil // it is gone already
	}
	go s.read()
	for {
		x, ctx := s.next()
		if x == nil {
			break
		}
		s.run(ctx, x)
	}
	s.mu.Lock()
	why, waiting := s.why, s.waiting
	s.waiting = nil
	s.mu.Unlock()
	if why == nil {
		return nil
	}
	if why.Code == shellv1.CodeTargetClosed || why.Code == shellv1.CodeCancelled {
		for _, x := range waiting {
			s.fail(x.id, refuse(why.Code, why.Message))
		}
	}
	s.fail("", why)
	return why
}

// End ends the session for a reason of the user's: CodeTargetClosed or CodeCancelled. The
// running job ends at once.
func (s *Session) End(code shellv1.ErrorCode) {
	s.finish(&Error{Code: code, Message: "the user ended this session"})
}

// finish ends the session once. why is nil when nobody is there to hear it.
func (s *Session) finish(why *Error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.over {
		if why == nil {
			s.conn.Close()
		}
		return
	}
	s.over, s.why = true, why
	if s.running != nil {
		s.running.cancel(errCancelled)
	}
	if why == nil {
		s.conn.Close()
	} else {
		time.AfterFunc(endGrace, func() { s.conn.Close() })
	}
	s.wake()
}

// wake runs with s.mu held.
func (s *Session) wake() {
	select {
	case s.changed <- struct{}{}:
	default:
	}
}

// next waits for a command. None means that the session is over.
func (s *Session) next() (*execution, context.Context) {
	for {
		s.mu.Lock()
		if s.over {
			s.mu.Unlock()
			return nil, nil
		}
		if len(s.waiting) > 0 {
			x := s.waiting[0]
			s.waiting, s.size = s.waiting[1:], s.size-s.waiting[0].size
			ctx, cancel := context.WithCancelCause(context.Background())
			x.cancel, s.running = cancel, x
			s.mu.Unlock()
			return x, ctx
		}
		s.mu.Unlock()
		<-s.changed
	}
}

func (s *Session) send(id string, r *shellv1.Response) error {
	r.RequestId, r.SessionGeneration = id, s.generation
	s.writing.Lock()
	defer s.writing.Unlock()
	err := WriteMessage(s.conn, MaxResponseBytes, r)
	if err != nil {
		// Not from here: the caller may hold the job's output.
		go s.finish(nil)
	}
	return err
}

func (s *Session) fail(id string, e *Error) {
	_ = s.send(id, &shellv1.Response{Payload: &shellv1.ResponseError{Error: &shellv1.Error{Code: e.Code, Message: e.Message, NotExecuted: e.NotExecuted}}})
}

func (s *Session) cancelled(id, target string, outcome shellv1.CancelOutcome) {
	_ = s.send(id, &shellv1.Response{Payload: &shellv1.ResponseCancelResult{CancelResult: &shellv1.CancelResult{TargetRequestId: target, Outcome: outcome}}})
}

func (s *Session) run(ctx context.Context, x *execution) {
	defer x.cancel(nil)
	var began time.Time
	var timeout *time.Timer
	started := func() {
		began = time.Now()
		if ms := x.exec.GetTimeoutMs(); ms > 0 && ms <= math.MaxInt64/uint64(time.Millisecond) {
			timeout = time.AfterFunc(time.Duration(ms)*time.Millisecond, func() { x.cancel(errTimedOut) })
		}
	}
	var order sync.Mutex // of seq, across the two streams
	var seq uint64
	result, err := s.runner.Run(ctx, Command{Text: x.exec.GetCommand(), Cwd: x.exec.GetCwd(), Env: x.exec.GetEnv()}, started,
		func(stream shellv1.OutputStream, data []byte) error {
			order.Lock()
			defer order.Unlock()
			seq++
			return s.send(x.id, &shellv1.Response{Payload: &shellv1.ResponseOutput{Output: &shellv1.OutputChunk{Stream: stream, Data: data, Seq: seq}}})
		})
	if timeout != nil {
		timeout.Stop()
	}
	terminal := &shellv1.Response{}
	outcome := shellv1.AlreadyCompleted
	switch told := (*Error)(nil); {
	case err == nil:
		r := &shellv1.ExecResult{ExitCode: result.ExitCode, Signal: result.Signal, DurationMs: uint64(time.Since(began).Milliseconds())}
		if result.Killed {
			r.ExitCode = nil
			r.TimedOut = context.Cause(ctx) == errTimedOut
			r.Cancelled = !r.TimedOut
			if r.Cancelled {
				outcome = shellv1.CancelledInFlight
			}
		}
		terminal.Payload = &shellv1.ResponseExecResult{ExecResult: r}
	default:
		if !errors.As(err, &told) {
			told = &Error{Code: shellv1.CodeExecFailed, Message: "the command couldn't be followed to its end", NotExecuted: began.IsZero()}
		}
		if told.NotExecuted && context.Cause(ctx) == errCancelled {
			told, outcome = refuse(shellv1.CodeCancelled, "cancelled before it started"), shellv1.CancelledBeforeExecution
			s.mu.Lock()
			if s.over && s.why != nil {
				told.Code = s.why.Code
			}
			s.mu.Unlock()
		}
		terminal.Payload = &shellv1.ResponseError{Error: &shellv1.Error{Code: told.Code, Message: told.Message, NotExecuted: told.NotExecuted}}
	}
	_ = s.send(x.id, terminal)
	s.mu.Lock()
	s.running, s.done[x.id] = nil, true
	cancels := x.cancels
	s.mu.Unlock()
	for _, id := range cancels {
		s.cancelled(id, x.id, outcome)
	}
}

// read takes requests until the stream ends or the agent breaks the protocol.
func (s *Session) read() {
	for {
		r := &shellv1.Request{}
		err := ReadMessage(s.conn, MaxRequestBytes, r)
		switch {
		case errors.Is(err, ErrFrameTooLarge):
			s.finish(&Error{Code: shellv1.CodeFrameTooLarge, Message: "the frame is too large"})
			return
		case errors.Is(err, ErrEmptyFrame), errors.Is(err, ErrMalformed):
			s.finish(&Error{Code: shellv1.CodeInvalidRequest, Message: "the frame can't be read"})
			return
		case err != nil:
			s.finish(nil)
			return
		}
		if !s.request(r) {
			return
		}
	}
}

// request answers everything but a command, which has to wait. false: the session is over.
func (s *Session) request(r *shellv1.Request) bool {
	id := r.GetRequestId()
	s.mu.Lock()
	over, used := s.over, s.used[id]
	s.used[id] = true
	s.mu.Unlock()
	switch {
	case over:
		return false
	case id == "" || len(id) > MaxRequestID || used:
		s.finish(&Error{Code: shellv1.CodeInvalidRequest, Message: "request_id is empty, too long or already used"})
		return false
	}
	if e := problem(r, s.generation, s.commandLimit); e != nil {
		s.fail(id, e)
		return true
	}
	switch p := r.GetPayload().(type) {
	case *shellv1.RequestGetCapabilities:
		_ = s.send(id, &shellv1.Response{Payload: &shellv1.ResponseCapabilities{Capabilities: &shellv1.CapabilitiesResult{Capabilities: capabilities()}}})
	case *shellv1.RequestExec:
		size := len(p.Exec.GetCommand()) + len(p.Exec.GetCwd())
		for name, value := range p.Exec.GetEnv() {
			size += len(name) + len(value)
		}
		s.mu.Lock()
		full := len(s.waiting) >= s.maxWaiting || len(s.waiting) > 0 && s.size+size > maxWaitingBytes
		if !full {
			s.waiting, s.size = append(s.waiting, &execution{id: id, exec: p.Exec, size: size}), s.size+size
			s.wake()
		}
		s.mu.Unlock()
		if full {
			s.fail(id, refuse(shellv1.CodeQueueFull, "too many commands wait already"))
		}
	case *shellv1.RequestCancel:
		s.cancel(id, p.Cancel.GetTargetRequestId())
	}
	return true
}

func (s *Session) cancel(id, target string) {
	s.mu.Lock()
	outcome := shellv1.CancelNotFound
	switch {
	case s.running != nil && s.running.id == target:
		// run answers, after the answer to the command.
		s.running.cancels = append(s.running.cancels, id)
		s.running.cancel(errCancelled)
		s.mu.Unlock()
		return
	case s.done[target]:
		outcome = shellv1.AlreadyCompleted
	}
	for i, x := range s.waiting {
		if x.id == target {
			s.waiting, s.size = append(s.waiting[:i:i], s.waiting[i+1:]...), s.size-x.size
			s.done[target] = true
			outcome = shellv1.CancelledBeforeExecution
			break
		}
	}
	s.mu.Unlock()
	if outcome == shellv1.CancelledBeforeExecution {
		s.fail(target, refuse(shellv1.CodeCancelled, "cancelled before it started"))
	}
	s.cancelled(id, target, outcome)
}
