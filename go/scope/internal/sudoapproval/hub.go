// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	// maxLine is the longest line either side reads. Room for the largest script and
	// command when JSON writes every byte as six, and for such a request in Base64.
	maxLine = 12 << 20
	// The service first sends what is already open. There is no mark at the end of
	// that, so this much silence ends it…
	settleAfter = 400 * time.Millisecond
	// …or this much time, when requests keep coming.
	settleAtMost = 3 * time.Second
	// signTimeout: the request goes through the socket once more.
	signTimeout = 20 * time.Second
)

type signed struct {
	frame *signedFrame
	err   error
}

type signing struct {
	id   string
	done chan signed // closed when the connection is lost
}

// hub has the requests, the way to the service, and what is to be done.
type hub struct {
	settleAfter time.Duration // shorter in tests

	mu    sync.Mutex
	state *approvals // under mu
	// out has lines for the service, while connected. Under mu.
	out *queue[[]byte]
	// signing is the one `sign` or `sign_job_off` that waits for its answer, with the
	// ID that the answer will have. Under mu.
	signing *signing
	// outputs are the questions for output that wait for their answers. Under mu.
	outputs map[outputKey][]chan *outputFrame

	effects *queue[effect]
	// flow is held while the requests are read from Flow and while one is answered, so
	// that a list from before an answer never brings its request back.
	flow *guarded[[]*remote]
	// jobs are the fixed jobs as last read. Held while they are read.
	jobs *guarded[[]jobItem]
	// flowChanged: something may have changed in Flow, or this computer can sign now.
	flowChanged chan struct{}
}

func newHub() *hub {
	return &hub{settleAfter: settleAfter, state: newApprovals(), outputs: map[outputKey][]chan *outputFrame{}, effects: newQueue[effect](), flow: newGuarded[[]*remote](),
		jobs: newGuarded[[]jobItem](), flowChanged: make(chan struct{}, 1)}
}

// change changes the state; the effects go out in the order of the changes.
func (h *hub) change(f func(*approvals) []effect) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.effects.put(f(h.state)...)
}

func (h *hub) sendLocked(m any) bool {
	if h.out == nil {
		return false
	}
	line, err := encode(m)
	if err != nil {
		slog.Warn("sudo approvals: can't encode a message", "err", err)
		return false
	}
	h.out.put(append(line, '\n'))
	return true
}

func (h *hub) send(m any) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.sendLocked(m)
}

func (h *hub) summary() Summary {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.state.summary()
}

func (h *hub) snapshot() snapshot {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.state.snapshot()
}

func (h *hub) detail(id string) *detail {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.state.detail(id)
}

func (h *hub) canSign() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.state.device != nil
}

// tryAnswer passes the user's answer on.
func (h *hub) tryAnswer(id string, approve, onToast bool) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if err := h.state.answer(id, approve, onToast); err != nil {
		return err
	}
	if m := h.state.remotes[id]; m != nil {
		h.effects.put(answerRemote{m, approve}, h.state.changed())
		return nil
	}
	if !h.sendLocked(&answerFrame{Type: "answer", ID: id, Decision: decision(approve)}) {
		// It never left: it can be given again.
		delete(h.state.answering, id)
		return errUnreachable
	}
	h.effects.put(h.state.changed())
	return nil
}

func decision(approve bool) string {
	if approve {
		return "approve"
	}
	return "deny"
}

// answerToast does the same for a toast, which is gone by now: a failure gets its own.
func (h *hub) answerToast(id string, approve bool) {
	if err := h.tryAnswer(id, approve, true); err != nil {
		h.effects.put(tell{"Your answer didn't count", err.Error()})
	}
}

func (h *hub) open(v view, focus bool) {
	h.change(func(a *approvals) []effect { return a.openView(v, focus) })
}

func (h *hub) show(v view) { h.change(func(a *approvals) []effect { return a.show(v) }) }

func (h *hub) changeJobs(f func(*jobs)) {
	h.change(func(a *approvals) []effect {
		f(&a.jobs)
		return []effect{a.changed()}
	})
}

func (h *hub) windowClosed() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.state.view = view{}
}

// askToSign has the root service sign something. Call with flow locked: one at a time,
// because only the ID says what an answer belongs to.
func (h *hub) askToSign(ctx context.Context, id string, frame any) (*signedFrame, error) {
	s := &signing{id: id, done: make(chan signed, 1)}
	h.mu.Lock()
	h.signing = s
	sent := h.sendLocked(frame)
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if h.signing == s {
			h.signing = nil
		}
	}()
	if !sent {
		return nil, errUnreachable
	}
	late := time.NewTimer(signTimeout)
	defer late.Stop()
	select {
	case got, ok := <-s.done:
		if !ok {
			return nil, errors.New("The connection to the approval service was lost.")
		}
		return got.frame, got.err
	case <-late.C:
		return nil, errors.New("The approval service didn't sign in time.")
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// signed hands on what the service answered to `sign`. Returns whether it was about
// that. A refusal has no ID if the request can't be read.
func (h *hub) signed(id string, result signed) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.signing
	if s == nil || s.id != id && (id != "" || result.err == nil) {
		return false
	}
	h.signing = nil
	s.done <- result
	return true
}

func (h *hub) nextWake(id string) nextWake {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.state.nextWake(id)
}

// wakeFailed: it didn't get through. The next `finished` tries again.
func (h *hub) wakeFailed(id string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.state.wakes, id)
}

// wakeDone: Flow took the wake, or refused it for good (n).
func (h *hub) wakeDone(id string, n *notice) {
	h.change(func(a *approvals) []effect {
		a.wakes[id] = true
		if n == nil {
			return nil
		}
		return a.addNotice(*n)
	})
	h.confirm(id)
}

// confirm stops the service from repeating a `finished`.
func (h *hub) confirm(id string) {
	// Not sent: the service repeats it on the next connection.
	h.send(&finishedAckFrame{Type: "finished_ack", ID: id})
}

// receive reads one message. Unknown types are for newer versions.
func (h *hub) receive(line []byte) {
	var head map[string]json.RawMessage
	if err := json.Unmarshal(line, &head); err != nil || !utf8.Valid(line) {
		slog.Warn("sudo approvals: unreadable message") // never what is in it
		return
	}
	var kind string
	_ = json.Unmarshal(head["type"], &kind)
	switch kind {
	case "request":
		read(h, line, new(requestFrame), (*approvals).request)
	case "resolved":
		read(h, line, new(resolvedFrame), func(a *approvals, f *resolvedFrame) []effect {
			return a.resolved(f.ID)
		})
	case "run":
		read(h, line, new(runFrame), (*approvals).run)
	case "run_output":
		if f := new(outputFrame); decodeFrame(line, f) {
			h.gotOutput(f)
		}
	case "finished":
		read(h, line, new(finishedFrame), func(_ *approvals, f *finishedFrame) []effect {
			return []effect{finished{f}}
		})
	case "device_key":
		read(h, line, new(deviceKeyFrame), (*approvals).deviceKey)
		signal(h.flowChanged)
	case "error":
		f := new(errorFrame)
		if !decodeFrame(line, f) {
			return
		}
		slog.Warn("sudo approvals: refused", "code", f.Code, "message", f.Message)
		if !h.signed(f.ID, signed{err: fmt.Errorf("This computer didn't sign it: %s.", f.Message)}) {
			h.change(func(a *approvals) []effect { return a.refused(f) })
		}
	case "signed":
		f := new(signedFrame)
		if decodeFrame(line, f) && !h.signed(f.ID, signed{frame: f}) {
			slog.Warn("sudo approvals: ignoring a signature nobody waits for")
		}
	default:
		slog.Debug("sudo approvals: ignoring a message", "type", kind)
	}
}

func decodeFrame(line []byte, m any) bool {
	if err := decode(line, m); err != nil {
		slog.Warn("sudo approvals: unreadable message", "type", fmt.Sprintf("%T", m))
		return false
	}
	return true
}

func read[M any](h *hub, line []byte, m M, f func(*approvals, M) []effect) {
	if decodeFrame(line, m) {
		h.change(func(a *approvals) []effect { return f(a, m) })
	}
}

// serve serves one connection until it ends. nil: the service closed it.
func (h *hub) serve(ctx context.Context, conn net.Conn) error {
	ctx, cancel := context.WithCancel(ctx)
	var tasks sync.WaitGroup
	defer tasks.Wait()
	defer cancel() // before that wait: it ends both
	defer conn.Close()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()

	out := newQueue[[]byte]()
	received := make(chan []byte, 16)
	ended := make(chan error, 2)
	tasks.Go(func() {
		r := bufio.NewReaderSize(conn, 64<<10)
		for {
			line, err := readLine(r)
			if err != nil {
				close(received) // what came before still counts
				ended <- err
				return
			}
			select {
			case received <- line:
			case <-ctx.Done():
				return
			}
		}
	})
	tasks.Go(func() {
		out.each(ctx, func(line []byte) {
			if _, err := conn.Write(line); err != nil {
				select {
				case ended <- err:
				default:
				}
				cancel()
			}
		})
	})

	h.mu.Lock()
	h.out = out
	h.sendLocked(&runsFrame{Type: "runs"})
	h.effects.put(h.state.connect()...)
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		h.out = nil
		h.forgetOutputs()
		if h.signing != nil {
			close(h.signing.done)
			h.signing = nil
		}
		h.effects.put(h.state.disconnect()...)
	}()

	latest := time.Now().Add(settleAtMost)
	settle := time.NewTimer(h.settleAfter)
	defer settle.Stop()
	settled := false
	for {
		select {
		case <-ctx.Done():
			select {
			case err := <-ended:
				return err
			default:
				return ctx.Err()
			}
		case line, ok := <-received:
			if !ok {
				if err := <-ended; err != io.EOF {
					return err
				}
				return nil
			}
			h.receive(line)
			if !settled {
				settle.Reset(min(h.settleAfter, max(0, time.Until(latest))))
			}
		case <-settle.C:
			settled = true
			h.change((*approvals).settle)
		}
	}
}

// readLine returns io.EOF only at the end of a whole line.
func readLine(r *bufio.Reader) ([]byte, error) {
	var line []byte
	for {
		part, err := r.ReadSlice('\n')
		if len(line)+len(part) > maxLine {
			return nil, errors.New("incomplete or too long line")
		}
		line = append(line, part...)
		switch {
		case err == nil:
			return line[:len(line)-1], nil
		case err == bufio.ErrBufferFull:
		case err == io.EOF && len(line) > 0:
			return nil, errors.New("incomplete or too long line")
		default:
			return nil, err
		}
	}
}
