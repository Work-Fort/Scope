// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"context"
	"errors"
	"io"
	"slices"
	"sync"
	"time"
)

const (
	maxQueue = 32
	// maxLedger is how many ended requests a session remembers.
	maxLedger = 4096
	// maxOut is how many frames wait for a slow reader.
	maxOut = 16

	actionTimeout = 90 * time.Second // above maxWait
	originTimeout = 5 * time.Second
	// sendTimeout is how long a reader may take nothing before its stream ends.
	sendTimeout = 15 * time.Second
	flushTime   = 2 * time.Second
)

// performer is the tab.
type performer interface {
	// perform returns at once with ctx's error when ctx ends before the action's
	// effect is complete.
	perform(ctx context.Context, r *ActionRequest) (*ActionResult, error)
	origin(ctx context.Context) string
}

// Session is one live tab under a grant. Its generation is never used again, and
// it never gets another tab. Streams may come and go; what they asked for ends
// with them, and nothing is done again on the next one.
type Session struct {
	GrantID    string
	Generation uint64

	codec  Codec
	grants *Grants
	tab    performer
	// decide and held are the tab's gate.
	decide func(id string, approved bool) error
	held   func() (Blocked, bool)

	// turn is held by the one action that runs, over all streams.
	turn chan struct{}
	done chan struct{}

	mu      sync.Mutex
	stream  *stream
	ledger  map[string]*task
	order   []string // the ledger's requests, oldest first
	stopped bool
	ended   *Error
}

func newSession(grants *Grants, grant Grant, codec Codec, tab performer) *Session {
	return &Session{GrantID: grant.ID, Generation: grant.Generation, codec: codec, grants: grants, tab: tab,
		turn: make(chan struct{}, 1), done: make(chan struct{}), ledger: map[string]*task{}}
}

type taskState int

const (
	queued taskState = iota
	running
	ended
)

// task is a request in the ledger, guarded by Session.mu.
type task struct {
	req   *ActionRequest
	state taskState
	// outcome is what a cancel is told once the state is ended.
	outcome CancelOutcome
	// cause is why a running action was cut off.
	cause  *Error
	cancel context.CancelFunc
	// reported is closed after the result was sent.
	reported chan struct{}
}

type stream struct {
	conn   io.ReadWriteCloser
	ctx    context.Context
	cancel context.CancelFunc
	out    chan []byte
	// flush is closed when nothing more is to be read, only to be written.
	flush     chan struct{}
	flushOnce sync.Once
	wake      chan struct{}
	wg        sync.WaitGroup

	// guarded by Session.mu
	queue   []*task
	running *task
}

// Done is closed when the session has ended.
func (s *Session) Done() <-chan struct{} { return s.done }

// Serve speaks the protocol on conn until it closes, and then closes it. A new
// stream takes the place of the one before it.
func (s *Session) Serve(ctx context.Context, conn io.ReadWriteCloser) error {
	sm := &stream{conn: conn, out: make(chan []byte, maxOut), flush: make(chan struct{}), wake: make(chan struct{}, 1)}
	sm.ctx, sm.cancel = context.WithCancel(ctx)
	stopClosing := context.AfterFunc(sm.ctx, func() { conn.Close() })
	defer func() {
		sm.cancel()
		if stopClosing() {
			conn.Close()
		}
		sm.wg.Wait()
	}()

	asking, cancel := context.WithTimeout(sm.ctx, originTimeout)
	origin := s.tab.origin(asking)
	cancel()
	// Before anyone else can reach the stream: the hello is always first.
	s.send(sm, ServerMessage{Hello: s.hello(origin)})

	s.mu.Lock()
	if s.ended != nil {
		defer s.mu.Unlock()
		return s.ended
	}
	if s.stream != nil {
		s.dismiss(s.stream, fail(CodeCancelled, "another connection has taken over; nothing is done again"))
	}
	s.stream = sm
	s.mu.Unlock()

	sm.wg.Go(func() { sm.write() })
	sm.wg.Go(func() { s.work(sm) })

	err := s.read(sm)
	s.mu.Lock()
	s.cut(sm, errStreamGone())
	if s.stream == sm {
		s.stream = nil
	}
	s.mu.Unlock()
	return err
}

func errStreamGone() *Error {
	return fail(CodeCancelled, "the connection ended; nothing is done again")
}

func (s *Session) hello(origin string) *BrowserBridgeHello {
	caps := []Capability{CapSnapshot, CapScreenshot, CapNavigate, CapClick, CapType, CapSelect, CapScroll, CapUploadApprovedFile, CapWait, CapCancel}
	if s.grants.orders(s.GrantID) {
		caps = append(caps, CapUnattendedOrdering)
	}
	return &BrowserBridgeHello{ProtocolVersion: ProtocolVersion, SessionGeneration: s.Generation, Capabilities: caps,
		MaxFrameBytes: MaxFrameBytes, MaxScreenshotChunkBytes: MaxScreenshotChunkBytes, TargetOrigin: origin}
}

// finish ends the stream once what waits is written, or flushTime is over: the
// reader may take nothing any more.
func (sm *stream) finish() {
	sm.flushOnce.Do(func() {
		close(sm.flush)
		time.AfterFunc(flushTime, sm.cancel)
	})
}

func (sm *stream) write() {
	defer sm.cancel()
	put := func(b []byte) bool { return WriteFrame(sm.conn, b, MaxFrameBytes) == nil }
	for {
		select {
		case b := <-sm.out:
			if !put(b) {
				return
			}
		case <-sm.flush:
			for {
				select {
				case b := <-sm.out:
					if !put(b) {
						return
					}
				default:
					return
				}
			}
		case <-sm.ctx.Done():
			return
		}
	}
}

// send never runs with Session.mu: a slow reader must not hold up Stop.
func (s *Session) send(sm *stream, m ServerMessage) {
	b, err := s.codec.EncodeServer(m)
	if (err != nil || len(b) > MaxFrameBytes) && m.Result != nil {
		b, err = s.codec.EncodeServer(ServerMessage{Result: s.failed(m.Result.RequestID, fail(CodeTooLarge, "the result does not fit in a frame"))})
	}
	if err != nil {
		sm.cancel()
		return
	}
	late := time.NewTimer(sendTimeout)
	defer late.Stop()
	select {
	case sm.out <- b:
	case <-sm.ctx.Done():
	case <-late.C:
		sm.cancel()
	}
}

func (s *Session) failed(id string, err *Error) *ActionResult {
	return &ActionResult{RequestID: id, SessionGeneration: s.Generation, Error: err}
}

func (s *Session) read(sm *stream) error {
	for {
		b, err := ReadFrame(sm.conn, MaxFrameBytes)
		switch {
		case errors.Is(err, ErrFrameTooLarge), errors.Is(err, ErrEmptyFrame):
			// Where the next frame begins is unknown, so this is the end.
			code := CodeInvalidRequest
			if errors.Is(err, ErrFrameTooLarge) {
				code = CodeFrameTooLarge
			}
			s.send(sm, ServerMessage{Error: fail(code, "%s", err)})
			sm.finish()
			<-sm.ctx.Done()
			return err
		case errors.Is(err, io.EOF):
			return nil
		case err != nil:
			if sm.ctx.Err() != nil {
				return s.whyEnded()
			}
			return err
		}
		m, err := s.codec.DecodeClient(b)
		switch {
		case err != nil:
			s.send(sm, ServerMessage{Error: fail(CodeInvalidRequest, "the message can't be read")})
		case m.Cancel != nil:
			s.cancelRequest(sm, m.Cancel.TargetRequestID)
		default:
			if err := s.accept(sm, m.Action); err != nil {
				s.send(sm, ServerMessage{Result: s.failed(m.Action.RequestID, err)})
			}
		}
	}
}

func (s *Session) whyEnded() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ended != nil {
		return s.ended
	}
	return errStreamGone()
}

// accept queues a request. A refused one is not in the ledger: it never ran, and
// its ID is still free.
func (s *Session) accept(sm *stream, r *ActionRequest) *Error {
	if err := r.check(); err != nil {
		if len(r.RequestID) > maxRequestID {
			r.RequestID = ""
		}
		return err
	}
	if r.SessionGeneration != s.Generation {
		return fail(CodeStaleSession, "this is session %d, not %d", s.Generation, r.SessionGeneration)
	}
	if !s.grants.controls(s.GrantID) {
		return errNotGranted()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	switch {
	case s.ended != nil:
		return s.ended
	case s.ledger[r.RequestID] != nil:
		return fail(CodeDuplicateRequest, "this request_id was used before; the action is not done again")
	case s.stopped:
		return fail(CodeStopped, "the owner has stopped the browser")
	case len(sm.queue) >= maxQueue:
		return fail(CodeQueueFull, "at most %d actions can wait", maxQueue)
	}
	t := &task{req: r, reported: make(chan struct{})}
	s.ledger[r.RequestID] = t
	s.order = append(s.order, r.RequestID)
	for i := 0; len(s.order) > maxLedger && i < len(s.order); {
		if id := s.order[i]; s.ledger[id].state == ended {
			delete(s.ledger, id)
			s.order = slices.Delete(s.order, i, i+1)
		} else {
			i++
		}
	}
	sm.queue = append(sm.queue, t)
	select {
	case sm.wake <- struct{}{}:
	default:
	}
	return nil
}

func errNotGranted() *Error {
	return fail(CodeNotGranted, "the owner's permission has ended")
}

func (s *Session) work(sm *stream) {
	for {
		select {
		case <-sm.wake:
		case <-sm.ctx.Done():
			return
		}
		for s.workOne(sm) {
		}
	}
}

// workOne runs the next action of the queue, if there is one.
func (s *Session) workOne(sm *stream) bool {
	select {
	case s.turn <- struct{}{}:
		defer func() { <-s.turn }()
	case <-sm.ctx.Done():
		return false
	}
	ctx, cancel := context.WithTimeout(sm.ctx, actionTimeout)
	defer cancel()
	s.mu.Lock()
	if len(sm.queue) == 0 {
		s.mu.Unlock()
		return false
	}
	t := sm.queue[0]
	sm.queue = sm.queue[1:]
	sm.running, t.state, t.cancel = t, running, cancel
	s.mu.Unlock()

	var res *ActionResult
	var err error
	if s.grants.controls(s.GrantID) {
		if res, err = s.tab.perform(ctx, t.req); err == nil {
			res.TargetOrigin = s.tab.origin(ctx)
		}
	} else {
		err = errNotGranted()
	}

	s.mu.Lock()
	sm.running, t.state, t.outcome = nil, ended, AlreadyCompleted
	if err != nil {
		var e *Error
		switch {
		case errors.As(err, &e):
		case errors.Is(err, context.DeadlineExceeded) && t.cause == nil:
			e = &Error{Code: CodeTimeout, Message: "the action took too long", MayHaveExecuted: true}
		case ctx.Err() != nil && (errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded)):
			t.outcome = CancelledInFlight
			if t.cause == nil {
				t.cause = errStreamGone()
			}
			cut := *t.cause
			cut.MayHaveExecuted = true
			e = &cut
		case errors.Is(err, errBrowserGone):
			e = errTabClosed()
			e.MayHaveExecuted = true
		default:
			e = &Error{Code: CodeInternal, Message: "the browser could not do this", MayHaveExecuted: true}
		}
		res = s.failed("", e)
	}
	s.mu.Unlock()

	res.RequestID, res.SessionGeneration = t.req.RequestID, s.Generation
	if res.Screenshot != nil {
		s.sendChunks(sm, res)
	}
	s.send(sm, ServerMessage{Result: res})
	close(t.reported)
	return true
}

func (s *Session) sendChunks(sm *stream, res *ActionResult) {
	data := res.Screenshot.data
	total := len(data)
	for i, offset := uint32(0), 0; offset < total; i++ {
		size := min(MaxScreenshotChunkBytes, total-offset)
		s.send(sm, ServerMessage{ScreenshotChunk: &ScreenshotChunk{RequestID: res.RequestID, SessionGeneration: s.Generation, Index: i,
			Offset: uint32(offset), TotalBytes: uint32(total), Last: offset+size == total, Data: data[offset : offset+size]}})
		offset += size
	}
}

// cancelRequest answers what really became of the action.
func (s *Session) cancelRequest(sm *stream, id string) {
	answer := func(o CancelOutcome) {
		s.send(sm, ServerMessage{CancelResult: &CancelResult{TargetRequestID: id, Outcome: o}})
	}
	cause := fail(CodeCancelled, "cancelled on request")
	s.mu.Lock()
	t := s.ledger[id]
	switch {
	case t == nil:
		s.mu.Unlock()
		if len(id) > maxRequestID {
			id = ""
		}
		answer(CancelNotFound)
	case t.state == ended:
		outcome := t.outcome
		s.mu.Unlock()
		answer(outcome)
	case t.state == queued:
		// Only a stream that has ended has others, and its queue is empty.
		sm.queue = slices.DeleteFunc(sm.queue, func(other *task) bool { return other == t })
		t.state, t.outcome = ended, CancelledBeforeExecution
		s.mu.Unlock()
		s.report(sm, []*task{t}, cause)
		answer(CancelledBeforeExecution)
	default:
		if t.cause == nil {
			t.cause = cause
		}
		t.cancel()
		s.mu.Unlock()
		// It may still turn out that the action was done. Meanwhile others can be cancelled.
		sm.wg.Go(func() {
			select {
			case <-t.reported:
			case <-sm.ctx.Done():
				return
			}
			s.mu.Lock()
			outcome := t.outcome
			s.mu.Unlock()
			answer(outcome)
		})
	}
}

// cut ends everything that sm asked for, and returns what had not begun, for
// report. The caller has the lock.
func (s *Session) cut(sm *stream, cause *Error) []*task {
	waiting := sm.queue
	sm.queue = nil
	for _, t := range waiting {
		t.state, t.outcome = ended, CancelledBeforeExecution
	}
	if t := sm.running; t != nil {
		if t.cause == nil {
			t.cause = cause
		}
		t.cancel()
	}
	return waiting
}

func (s *Session) report(sm *stream, cut []*task, cause *Error) {
	for _, t := range cut {
		s.send(sm, ServerMessage{Result: s.failed(t.req.RequestID, cause)})
		close(t.reported)
	}
}

// Stop cancels everything that waits or runs, and refuses more until Resume. The
// tab and the grant stay.
func (s *Session) Stop() {
	cause := fail(CodeCancelled, "the owner has stopped the browser")
	s.mu.Lock()
	s.stopped = true
	if sm := s.stream; sm != nil {
		cut := s.cut(sm, cause)
		// With the lock, as Serve waits for wg once s.stream is another.
		sm.wg.Go(func() { s.report(sm, cut, cause) })
	}
	s.mu.Unlock()
}

// Resume allows actions again. Nothing that Stop cancelled comes back.
func (s *Session) Resume() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stopped = false
}

// Blocked is what waits for the owner's decision, if anything.
func (s *Session) Blocked() (Blocked, bool) { return s.held() }

// Approve adds the website of what is blocked to the grant and lets the tab go
// there. A popup opens in the same tab. The action behind it is not done again.
func (s *Session) Approve(ctx context.Context, id string) error {
	b, ok := s.held()
	if !ok || b.ID != id {
		return ErrNotHeld
	}
	if err := s.grants.ApproveOrigin(ctx, s.GrantID, b.Origin, b.Kind == BlockedPopup); err != nil {
		return err
	}
	return s.decide(id, true)
}

// Deny gives up what is blocked; the tab stays where it is.
func (s *Session) Deny(id string) error { return s.decide(id, false) }

// end is final. It reports why to the stream, and closes that.
func (s *Session) end(why *Error) {
	s.mu.Lock()
	if s.ended != nil {
		s.mu.Unlock()
		return
	}
	defer s.mu.Unlock()
	s.ended = why
	close(s.done)
	if s.stream != nil {
		s.dismiss(s.stream, why)
	}
}

// dismiss cancels what a stream asked for, tells it why, and closes it. The
// caller has the lock.
func (s *Session) dismiss(sm *stream, why *Error) {
	last := sm.running
	cut := s.cut(sm, why)
	sm.wg.Go(func() {
		s.report(sm, cut, why)
		if last != nil {
			select {
			case <-last.reported:
			case <-time.After(flushTime):
			}
		}
		s.send(sm, ServerMessage{Error: why})
		sm.finish()
	})
}
