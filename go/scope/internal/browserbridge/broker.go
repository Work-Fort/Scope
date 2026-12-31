// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"context"
	"errors"
	"io"
	"slices"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

const (
	// maxQueue is how many actions can wait. With MaxRequestBytes it bounds their size.
	maxQueue = 32
	// maxLedger is how many request IDs a session can use. They are never forgotten
	// while it lasts; see Session.handle for what happens then.
	maxLedger = 4096
	// maxOut is how many answers can wait for a slow reader before the next action
	// begins, and maxUnread before the next request is read.
	maxOut    = 16
	maxUnread = 256

	originTimeout = 5 * time.Second
	// sendTimeout is how long a reader may take nothing before its stream ends.
	sendTimeout = 15 * time.Second
	// flushTime is how long the last answers may take.
	flushTime = 5 * time.Second
)

// performer is the tab.
type performer interface {
	// perform returns at once with ctx's error when ctx ends before the action's
	// effect is complete.
	perform(ctx context.Context, r *Request) (*result, error)
	origin(ctx context.Context) string
}

// result is what an action has besides its success.
type result struct {
	snapshot *browserv1.BrowserSnapshot
	picture  *picture
}

type picture struct {
	format        browserv1.BrowserImageFormat
	width, height uint32
	data          []byte
}

// Session is one live tab under a grant, and never gets another one. Streams come
// and go. Each is a session of the protocol: it has a generation of its own, what
// it asked for ends with it, and nothing is done again on the next one.
type Session struct {
	GrantID string

	grants *Grants
	tab    performer
	// decide and held are the tab's gate.
	decide func(id string, approved bool) error
	held   func() (Blocked, bool)
	// allowed is what the owner allows now.
	allowed func() []Capability
	// shared are the files that the owner shares now.
	shared func() fileSource
	// maxFrame is the longest answer.
	maxFrame            int
	maxQueue, maxLedger int

	done chan struct{}
	// opening makes the streams' generations go up in the order that they take over.
	opening sync.Mutex

	mu sync.Mutex
	// cond is for every change of what mu guards, and for the end of a stream.
	cond    *sync.Cond
	stream  *stream
	busy    bool // an action is in the tab, of whatever stream
	stopped bool
	ended   *Error
}

func newSession(grants *Grants, grantID string, tab performer) *Session {
	s := &Session{GrantID: grantID, grants: grants, tab: tab, done: make(chan struct{}), maxQueue: maxQueue, maxLedger: maxLedger, maxFrame: MaxResponseBytes,
		shared: func() fileSource { return new(FileSet).list }}
	s.cond = sync.NewCond(&s.mu)
	s.allowed = func() []Capability {
		if grants.controls(grantID) {
			return everything
		}
		return nil
	}
	return s
}

// task is an action that waits or runs.
type task struct {
	id     string
	req    *Request
	ctx    context.Context
	cancel context.CancelFunc
}

type stream struct {
	conn       io.ReadWriteCloser
	ctx        context.Context
	cancel     context.CancelFunc
	generation uint64
	listing    *Listing
	wg         sync.WaitGroup

	// The rest is guarded by Session.mu.

	// ledger has every request ID that was used, and whether a cancel can name it.
	ledger  map[string]bool
	queue   []*task
	running *task
	out     []browserv1.Message
	// draining: the ledger is full. The stream ends after what was accepted.
	draining bool
	// closing: nothing more is read or done; out is still sent. why is for Serve.
	closing bool
	why     error
}

// Done is closed when the session has ended.
func (s *Session) Done() <-chan struct{} { return s.done }

// Serve speaks the protocol on conn until it closes, and then closes it. A new
// stream takes the place of the one before it.
func (s *Session) Serve(ctx context.Context, conn io.ReadWriteCloser) error {
	sm := &stream{conn: conn, ledger: map[string]bool{}}
	sm.ctx, sm.cancel = context.WithCancel(ctx)
	stopClosing := context.AfterFunc(sm.ctx, func() {
		conn.Close()
		s.mu.Lock()
		defer s.mu.Unlock()
		s.cond.Broadcast()
	})
	defer func() {
		sm.cancel()
		if stopClosing() {
			conn.Close()
		}
		sm.wg.Wait()
	}()
	if err := s.open(sm); err != nil {
		return err
	}
	sm.wg.Go(func() { s.write(sm) })
	sm.wg.Go(func() { s.work(sm) })
	err := s.read(sm)

	s.mu.Lock()
	defer s.mu.Unlock()
	s.drop(sm)
	if s.stream == sm {
		s.stream = nil
	}
	s.cond.Broadcast()
	if sm.why != nil {
		return sm.why
	}
	return err
}

// open makes sm the session's stream. The hello is the first message on it.
func (s *Session) open(sm *stream) error {
	asking, cancel := context.WithTimeout(sm.ctx, originTimeout)
	defer cancel()
	origin := s.approvedOrigin(asking)

	s.opening.Lock()
	defer s.opening.Unlock()
	generation, err := s.grants.nextGeneration(sm.ctx, s.GrantID)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ended != nil {
		return s.ended
	}
	if err != nil {
		return err
	}
	sm.generation = generation
	sm.listing = &Listing{generation: generation, source: s.shared()}
	sm.out = append(sm.out, &Hello{ProtocolVersion: ProtocolVersion, SessionGeneration: generation,
		Capabilities: &browserv1.BrowserCapabilities{Capabilities: s.allowed()}, MaxFrameBytes: MaxResponseBytes,
		MaxScreenshotChunkBytes: MaxScreenshotChunkBytes, TargetOrigin: origin})
	if s.stream != nil {
		s.finish(s.stream, fail(CodeCancelled, "another connection has taken over; nothing is done again"))
	}
	s.stream = sm
	if s.stopped {
		s.finish(sm, errStopped())
	}
	return nil
}

func errStopped() *Error { return fail(CodeCancelled, "the owner has stopped the browser") }

// approvedOrigin is where the tab is, or "" when the owner didn't approve that.
func (s *Session) approvedOrigin(ctx context.Context) string {
	if o := s.tab.origin(ctx); s.grants.allowsOrigin(s.GrantID, o) {
		return o
	}
	return ""
}

func (s *Session) write(sm *stream) {
	defer sm.cancel()
	for {
		s.mu.Lock()
		for len(sm.out) == 0 && !sm.closing && sm.ctx.Err() == nil {
			s.cond.Wait()
		}
		if sm.ctx.Err() != nil {
			s.mu.Unlock()
			return
		}
		if len(sm.out) == 0 {
			s.mu.Unlock()
			// Closing with requests unread would make the system throw away what the
			// client hasn't read yet. So first only this direction ends.
			if c, ok := sm.conn.(interface{ CloseWrite() error }); ok && c.CloseWrite() == nil {
				<-sm.ctx.Done()
			}
			return
		}
		m := sm.out[0]
		sm.out = sm.out[1:]
		s.cond.Broadcast()
		s.mu.Unlock()

		limit := uint32(MaxResponseBytes)
		if _, ok := m.(*Hello); ok {
			limit = MaxHelloBytes
		}
		late := time.AfterFunc(sendTimeout, sm.cancel)
		err := WriteMessage(sm.conn, limit, m)
		late.Stop()
		if err != nil {
			return
		}
	}
}

// send never waits, as its caller has the lock: a slow reader must not hold up Stop.
func (s *Session) send(sm *stream, id string, r *Response) {
	r.RequestId, r.SessionGeneration = id, sm.generation
	sm.out = append(sm.out, r)
	s.cond.Broadcast()
}

func (s *Session) sendError(sm *stream, id string, e *Error) {
	s.send(sm, id, &Response{Result: &browserv1.BrowserBridgeResponse_Error{
		Error: &browserv1.BrowserBridgeError{Code: e.Code, Message: e.Message, NotExecuted: e.NotExecuted}}})
}

func (s *Session) read(sm *stream) error {
	for {
		s.mu.Lock()
		for len(sm.out) > maxUnread && !sm.closing && sm.ctx.Err() == nil {
			s.cond.Wait()
		}
		closing := sm.closing
		s.mu.Unlock()
		if closing {
			_, _ = io.Copy(io.Discard, sm.conn)
			return nil
		}
		b, err := ReadFrame(sm.conn, MaxRequestBytes)
		switch {
		case errors.Is(err, ErrFrameTooLarge), errors.Is(err, ErrEmptyFrame):
			code := CodeInvalidRequest
			if errors.Is(err, ErrFrameTooLarge) {
				code = CodeFrameTooLarge
			}
			// Where the next frame begins is unknown, so this is the end.
			s.mu.Lock()
			s.breakOff(sm, fail(code, "%s", err))
			s.mu.Unlock()
		case errors.Is(err, io.EOF):
			return nil
		case err != nil:
			if sm.ctx.Err() != nil {
				return errStreamGone
			}
			return err
		default:
			s.handle(sm, b)
		}
	}
}

var errStreamGone = errors.New("the connection ended; nothing is done again")

// handle takes one message of the client.
//
// Every request ID stays in the ledger as long as the stream lasts, so that none
// can ever be used twice. When the ledger is full the stream drains: new actions
// are refused with QUEUE_FULL, cancel and get_capabilities still work, and once
// the accepted actions have ended the stream closes, between two frames and
// without an error. The client goes on with a new stream, which has a new
// generation under the same grant.
func (s *Session) handle(sm *stream, message []byte) {
	r := &Request{}
	malformed := browserv1.Unmarshal(message, r) != nil
	capabilities := s.allowed()

	s.mu.Lock()
	defer s.mu.Unlock()
	if sm.closing {
		return
	}
	id := r.GetRequestId()
	_, used := sm.ledger[id]
	switch {
	case malformed:
		s.breakOff(sm, fail(CodeInvalidRequest, "%s", ErrMalformed))
		return
	case id == "" || len(id) > MaxRequestID:
		s.breakOff(sm, fail(CodeInvalidRequest, "request_id must have 1 to %d bytes", MaxRequestID))
		return
	case used:
		s.breakOff(sm, fail(CodeInvalidRequest, "this request_id was used before; nothing is done again"))
		return
	}
	isAction := r.GetGetCapabilities() == nil && r.GetCancel() == nil
	full := len(sm.ledger) >= s.maxLedger
	if !full {
		sm.ledger[id] = isAction
	}
	if err := problem(r, sm.generation); err != nil {
		s.sendError(sm, id, err)
		return
	}
	switch {
	case r.GetGetCapabilities() != nil:
		s.send(sm, id, &Response{Result: &browserv1.BrowserBridgeResponse_Capabilities{
			Capabilities: &browserv1.BrowserCapabilities{Capabilities: capabilities}}})
	case r.GetCancel() != nil:
		target := r.GetCancel().GetTargetRequestId()
		outcome := s.cancelTask(sm, target)
		s.send(sm, id, &Response{Result: &browserv1.BrowserBridgeResponse_CancelResult{
			CancelResult: &CancelResult{TargetRequestId: target, Outcome: outcome}}})
		s.drained(sm)
	case full:
		sm.draining = true
		s.sendError(sm, id, refuse(CodeQueueFull, "this connection has used up its request IDs; connect again after the open requests have ended"))
		s.drained(sm)
	case len(sm.queue) >= s.maxQueue:
		s.sendError(sm, id, refuse(CodeQueueFull, "at most %d actions can wait", s.maxQueue))
	default:
		sm.queue = append(sm.queue, &task{id: id, req: r})
		s.cond.Broadcast()
	}
}

// drained ends a stream that drains, once nothing is open. The caller has the lock.
func (s *Session) drained(sm *stream) {
	if sm.draining && sm.running == nil && len(sm.queue) == 0 {
		s.shut(sm, nil)
	}
}

// cancelTask is final at once: what the tab still says about the action is not
// sent any more. The caller has the lock.
func (s *Session) cancelTask(sm *stream, id string) browserv1.BrowserCancelOutcome {
	cause := "cancelled on request"
	if t := sm.running; t != nil && t.id == id {
		t.cancel()
		sm.running = nil
		s.sendError(sm, id, fail(CodeCancelled, "%s", cause))
		return CancelledInFlight
	}
	for i, t := range sm.queue {
		if t.id == id {
			sm.queue = slices.Delete(sm.queue, i, i+1)
			s.sendError(sm, id, refuse(CodeCancelled, "%s", cause))
			return CancelledBeforeExecution
		}
	}
	if sm.ledger[id] {
		return AlreadyCompleted
	}
	return CancelNotFound
}

func (s *Session) work(sm *stream) {
	for {
		s.mu.Lock()
		var t *task
		for !sm.closing && sm.ctx.Err() == nil {
			if len(sm.out) <= maxOut {
				if t = s.take(sm); t != nil {
					break
				}
			}
			s.cond.Wait()
		}
		s.mu.Unlock()
		if t == nil {
			return
		}
		s.do(sm, t)
	}
}

// take makes the next action the running one, if there is one and the tab is
// free. The caller has the lock.
func (s *Session) take(sm *stream) *task {
	if s.busy || len(sm.queue) == 0 {
		return nil
	}
	t := sm.queue[0]
	sm.queue = sm.queue[1:]
	timeout := DefaultTimeout
	if ms := t.req.GetTimeoutMs(); ms != 0 {
		timeout = time.Duration(ms) * time.Millisecond
	}
	t.ctx, t.cancel = context.WithTimeout(sm.ctx, timeout)
	s.busy, sm.running = true, t
	return t
}

func (s *Session) do(sm *stream, t *task) {
	defer t.cancel()
	responses, err := s.perform(sm, t)

	s.mu.Lock()
	defer s.mu.Unlock()
	s.busy = false
	s.cond.Broadcast()
	if sm.running != t { // it was cancelled, and that has been answered
		return
	}
	sm.running = nil
	if sm.ctx.Err() != nil { // the stream is gone, which is why the action failed
		return
	}
	if err != nil {
		s.sendError(sm, t.id, err)
	}
	for _, r := range responses {
		s.send(sm, t.id, r)
	}
	s.drained(sm)
}

func (s *Session) perform(sm *stream, t *task) ([]*Response, *Error) {
	if !slices.Contains(s.allowed(), capabilityOf(t.req)) {
		return nil, refuse(CodeCapabilityDenied, "the owner doesn't allow this")
	}
	var res *result
	var page *Response
	var err error
	if list := t.req.GetListApprovedFiles(); list != nil { // it has nothing to do with the tab
		page, err = sm.listing.Page(t.ctx, t.id, list.GetCursor(), s.maxFrame)
	} else {
		res, err = s.tab.perform(t.ctx, t.req)
	}
	var e *Error
	switch {
	case err == nil:
	case errors.As(err, &e):
		return nil, e
	case errors.Is(err, context.DeadlineExceeded):
		return nil, fail(CodeTimeout, "the action took too long")
	case errors.Is(err, errBrowserGone):
		return nil, errTabClosed()
	default:
		return nil, fail(CodeInvalidRequest, "the browser could not do this")
	}
	switch {
	case page != nil:
		return []*Response{page}, nil
	case res.snapshot != nil:
		return []*Response{{Result: &browserv1.BrowserBridgeResponse_Snapshot{Snapshot: res.snapshot}}}, nil
	case res.picture != nil:
		return res.picture.chunks(), nil
	}
	return []*Response{{Result: &browserv1.BrowserBridgeResponse_ActionOk{
		ActionOk: &browserv1.BrowserActionOk{TargetOrigin: s.approvedOrigin(t.ctx)}}}}, nil
}

func (p *picture) chunks() (out []*Response) {
	offset := 0
	for part := range slices.Chunk(p.data, MaxScreenshotChunkBytes) {
		out = append(out, &Response{Result: &browserv1.BrowserBridgeResponse_Screenshot{Screenshot: &browserv1.BrowserScreenshotChunk{
			Format: p.format, Width: p.width, Height: p.height, TotalBytes: uint32(len(p.data)), Offset: uint32(offset), Data: part}}})
		offset += len(part)
	}
	return out
}

// The caller of the following four has the lock.

// drop ends everything that sm asked for, without an answer.
func (s *Session) drop(sm *stream) {
	if sm.running != nil {
		sm.running.cancel()
	}
	sm.running, sm.queue = nil, nil
}

// shut lets sm send what is in out, and no more.
func (s *Session) shut(sm *stream, why error) {
	if sm.closing {
		return
	}
	sm.closing, sm.why = true, why
	time.AfterFunc(flushTime, sm.cancel)
	s.cond.Broadcast()
}

// breakOff ends a stream that broke the protocol. Its open requests get no answer.
func (s *Session) breakOff(sm *stream, why *Error) {
	if sm.closing {
		return
	}
	s.drop(sm)
	s.sendError(sm, "", why)
	s.shut(sm, why)
}

// finish ends a stream for a reason that holds for all its requests: each gets it.
func (s *Session) finish(sm *stream, why *Error) {
	if sm.closing {
		return
	}
	if sm.running != nil {
		s.sendError(sm, sm.running.id, fail(why.Code, "%s", why.Message))
	}
	for _, t := range sm.queue {
		s.sendError(sm, t.id, refuse(why.Code, "%s", why.Message))
	}
	s.breakOff(sm, fail(why.Code, "%s", why.Message))
}

// Stop cancels everything that waits or runs, ends the stream, and refuses more
// until Resume. The tab and the grant stay.
func (s *Session) Stop() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.stopped = true
	if s.stream != nil {
		s.finish(s.stream, errStopped())
	}
}

// Resume allows new streams again. Nothing that Stop cancelled comes back.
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

// ApproveAnyOrigin lets the grant's tab and its popups go to every http and https website
// from now on, and what is blocked goes on. id is what the owner was asked about.
func (s *Session) ApproveAnyOrigin(ctx context.Context, id string) error {
	if b, ok := s.held(); !ok || b.ID != id {
		return ErrNotHeld
	}
	if err := s.grants.allowAnyOrigin(ctx, s.GrantID); err != nil {
		return err
	}
	// Something newer may have been blocked right before the grant changed. After that
	// nothing is any more.
	if b, ok := s.held(); ok {
		if err := s.decide(b.ID, true); err != nil && !errors.Is(err, ErrNotHeld) {
			return err
		}
	}
	return nil
}

// Origin is the website that the tab shows, for the owner only: it may be one that the
// owner hasn't approved. It is "" when there is none, or when the page doesn't answer.
func (s *Session) Origin(ctx context.Context) string { return originOrNone(s.tab.origin(ctx)) }

// Deny gives up what is blocked; the tab stays where it is.
func (s *Session) Deny(id string) error { return s.decide(id, false) }

// end is final. It reports why to the stream, and closes that.
func (s *Session) end(why *Error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ended != nil {
		return
	}
	s.ended = why
	close(s.done)
	if s.stream != nil {
		s.finish(s.stream, why)
	}
}
