// SPDX-License-Identifier: Apache-2.0

package printerbridge

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/Work-Fort/Replicator/pkg/driver/cc2"
	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

const (
	// maxMessage is far above what Replicator sends.
	maxMessage   = 256 << 10
	writeTimeout = 10 * time.Second
	// maxWaiting commands can wait for their turn, and maxCommands are taken in one
	// session, as the ID of each is remembered. The next session can have as many again.
	maxWaiting  = 32
	maxCommands = 10_000
	maxID       = 128
)

var (
	errProtocol  = errors.New("the 3D printer service broke the contract")
	errSignedOut = errors.New("signed out")
)

// session is one connection to Replicator. Commands run in the order they came in, one
// at a time up to where the driver has them, and never twice. The emergency stop overtakes
// all that wait.
type session struct {
	l   *line
	ws  *websocket.Conn
	id  string
	ctx context.Context
	end context.CancelCauseFunc
	// work is everything that may still write to the printer.
	work sync.WaitGroup

	// give is held while a command is handed to the driver, so that none gets there
	// between an emergency stop and what it overtakes.
	give    sync.Mutex
	waiting []*wire.PrinterCommand
	seen    map[string]bool
	more    chan struct{} // has a value when there may be a command in waiting
	// preempt ends the download of the upload that is being prepared; nil without one.
	preempt context.CancelFunc

	out     sync.Mutex
	replies []*wire.PrinterReply
}

// serve runs one connection to its end, and returns why it ended. Nothing of it is under
// way any more then.
func (l *line) serve(ctx context.Context, ws *websocket.Conn) error {
	defer ws.Close()
	ws.SetReadLimit(maxMessage)
	t := l.b.o.timing
	link, _ := l.now()
	hello, err := wire.PrinterHello{ID: l.p.ID, Name: l.p.Name, AllowControl: link.GetAllowControl(), LocalLinkGen: link.GetLocalLinkGen()}.Frame()
	if err != nil {
		return err
	}
	s := &session{l: l, ws: ws, seen: map[string]bool{}, more: make(chan struct{}, 1)}
	s.ctx, s.end = context.WithCancelCause(ctx)
	defer context.AfterFunc(s.ctx, func() {
		if ctx.Err() != nil { // the user's side ended it
			_ = ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""), time.Now().Add(time.Second))
		}
		ws.Close() // ends the reading
	})()
	if err := s.write(hello); err != nil {
		return err
	}
	f, err := s.read(t.silence)
	if err != nil {
		return err
	}
	if f.Session == "" || f.PrinterID != l.p.ID {
		return errProtocol
	}
	s.id = f.Session
	l.setLive(true)
	l.set(func() { l.fort = Connected })

	var helpers sync.WaitGroup
	helpers.Go(func() { s.tell(link.GetLocalLinkGen()) })
	helpers.Go(s.watch)
	s.work.Go(s.runCommands)
	for err == nil {
		if f, err = s.read(t.silence); err != nil {
			break
		}
		switch {
		case f.Session != "":
			err = errProtocol // a second welcome
		case f.Command != nil:
			err = s.take(f)
		}
	}
	s.end(err)
	l.setLive(false)
	s.work.Wait()
	helpers.Wait()
	return context.Cause(s.ctx)
}

func (s *session) read(silence time.Duration) (wire.PrinterFrame, error) {
	alive := func() { _ = s.ws.SetReadDeadline(time.Now().Add(silence)) }
	pong := func(data string) error {
		alive()
		_ = s.ws.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(writeTimeout))
		return nil
	}
	s.ws.SetPingHandler(pong)
	alive()
	kind, data, err := s.ws.ReadMessage()
	if err != nil {
		return wire.PrinterFrame{}, err
	}
	if kind != websocket.TextMessage {
		return wire.PrinterFrame{}, errProtocol
	}
	return wire.ReadPrinterFrame(data)
}

// write is for one goroutine at a time.
func (s *session) write(frame []byte) error {
	_ = s.ws.SetWriteDeadline(time.Now().Add(writeTimeout))
	return s.ws.WriteMessage(websocket.TextMessage, frame)
}

// watch ends the session when the user signs out of the fort: it is theirs only.
func (s *session) watch() {
	tick := time.NewTicker(s.l.b.o.timing.recheck)
	defer tick.Stop()
	for {
		select {
		case <-s.ctx.Done():
			return
		case <-tick.C:
			if !s.l.b.o.SignedIn(s.ctx, s.l.p.Fort) && s.ctx.Err() == nil {
				s.end(errSignedOut)
				return
			}
		}
	}
}

// tell writes what Replicator has to know: replies first, then the connection to the
// printer, then how the printer is, when there is news. Nothing queues up behind a slow
// network but the replies.
func (s *session) tell(gen uint64) {
	t := s.l.b.o.timing
	var (
		told     *wire.PrinterLink // nil: only the hello
		report   *wire.PrinterTelemetry
		reported time.Time
		wrote    = time.Now()
		// answered: the next report counts, as Replicator waits for one that is younger
		// than the command.
		answered bool
	)
	send := func(frame []byte, err error) bool {
		if err == nil {
			err = s.write(frame)
		}
		if err != nil {
			s.end(err)
			return false
		}
		wrote = time.Now()
		return true
	}
	timer := time.NewTimer(0)
	defer timer.Stop()
	for s.ctx.Err() == nil {
		s.out.Lock()
		replies := s.replies
		s.replies = nil
		s.out.Unlock()
		for _, r := range replies {
			if !send(wire.PrinterReplyFrame(r)) {
				return
			}
			answered = true
		}
		link, now := s.l.now()
		if told == nil || told.GetLocalLinkGen() != link.GetLocalLinkGen() || told.GetAllowControl() != link.GetAllowControl() ||
			told.GetLink().GetPhase() != link.GetLink().GetPhase() || told.GetLink().GetReason() != link.GetLink().GetReason() {
			if !send(wire.PrinterLinkFrame(link)) {
				return
			}
			told, gen = link, link.GetLocalLinkGen()
		}
		next := t.beat - time.Since(wrote)
		if now != nil && now != report && wire.PrinterLinkUp(link) && now.GetLocalLinkGen() == gen {
			wait := time.Duration(0)
			switch news := wire.NewsOfPrinter(report, now); {
			case report == nil || answered || news == wire.PrinterState:
			case news == wire.PrinterDisplay:
				wait = t.display - time.Since(reported)
			default:
				wait = t.same - time.Since(reported)
			}
			if wait <= 0 {
				if !send(wire.PrinterTelemetryFrame(now)) {
					return
				}
				report, reported, answered = now, time.Now(), false
				next = t.beat
			} else {
				next = min(next, wait)
			}
		}
		if next <= 0 {
			if !send(wire.PrinterHeartbeatFrame(gen)) {
				return
			}
			next = t.beat
		}
		timer.Reset(next)
		select {
		case <-s.ctx.Done():
		case <-s.l.wake:
		case <-timer.C:
		}
	}
}

func (s *session) reply(r *wire.PrinterReply) {
	s.out.Lock()
	s.replies = append(s.replies, r)
	s.out.Unlock()
	s.l.news()
}

func (s *session) notSent(c *wire.PrinterCommand, why wire.NotSentReason, code string) {
	s.reply(wire.PrinterNotSent(c.GetCommandId(), why, code))
}

// The codes of BridgeCommandReply.error_code that the driver has no reply for. Where it has
// one, they are the same.
const (
	codeInvalid    = "invalid_command"
	codeReadOnly   = "read_only"
	codeGeneration = "generation_mismatch"
	codeStop       = "emergency_stop"
	codeTooMany    = "too_many_commands"
)

// take checks a command, and puts it in the queue.
func (s *session) take(f wire.PrinterFrame) error {
	c := f.Command
	id := c.GetCommandId()
	if id == "" || len(id) > maxID || len(s.seen) >= maxCommands {
		return errProtocol
	}
	if s.seen[id] {
		return nil // it has its reply, or gets it
	}
	s.seen[id] = true
	control, _ := s.l.controlled()
	switch {
	case !control: // whatever else it is: nothing is downloaded for it either
		s.notSent(c, wire.NotSentReadOnly, codeReadOnly)
	case f.Unknown:
		s.notSent(c, wire.NotSentOther, codeInvalid)
	case c.GetWsSessionId() != s.id:
		s.notSent(c, wire.NotSentGeneration, codeGeneration)
	case c.GetEmergencyStop() != nil:
		s.emergencyStop(c)
	default:
		s.give.Lock()
		full := len(s.waiting) >= maxWaiting
		if !full {
			s.waiting = append(s.waiting, c)
		}
		s.give.Unlock()
		if full {
			s.notSent(c, wire.NotSentOther, codeTooMany)
			return nil
		}
		select {
		case s.more <- struct{}{}:
		default:
		}
	}
	return nil
}

// emergencyStop goes to the driver right away, which overtakes what it has not written
// yet. What still waits here is never given to it.
func (s *session) emergencyStop(c *wire.PrinterCommand) {
	s.give.Lock()
	defer s.give.Unlock()
	p, err := s.l.driver.EmergencyStop(c.GetLocalLinkGen())
	if err != nil {
		s.reply(cc2.Reply(c.GetCommandId(), err)) // for another connection: it overtakes nothing
		return
	}
	for _, w := range s.waiting {
		s.notSent(w, wire.NotSentOther, codeStop)
	}
	s.waiting = nil
	if s.preempt != nil {
		s.preempt()
		s.preempt = nil
	}
	s.await(c, p)
}

// await replies when the printer has answered. Once the session is over nobody can be told,
// and what has not left is taken back.
func (s *session) await(c *wire.PrinterCommand, p *cc2.Pending) {
	s.work.Go(func() { s.reply(cc2.Reply(c.GetCommandId(), p.Wait(s.ctx))) })
}

func (s *session) runCommands() {
	for {
		for s.runNext() {
		}
		select {
		case <-s.ctx.Done():
			return
		case <-s.more:
		}
	}
}

// runNext returns false when no command waits.
func (s *session) runNext() bool {
	s.give.Lock()
	if len(s.waiting) == 0 || s.ctx.Err() != nil {
		s.give.Unlock()
		return false
	}
	c := s.waiting[0]
	s.waiting = s.waiting[1:]
	if c.GetUpload() != nil {
		ctx, cancel := context.WithCancel(s.ctx)
		defer cancel()
		s.preempt = cancel
		s.give.Unlock()
		if r := s.upload(ctx, c); r != nil {
			s.reply(r)
		}
		return true
	}
	defer s.give.Unlock()
	gen, d := c.GetLocalLinkGen(), s.l.driver
	var p *cc2.Pending
	var err error
	switch {
	case c.GetSetAutoRefill() != nil:
		p, err = d.SetAutoRefill(gen, c.GetSetAutoRefill().GetEnabled())
	case c.GetStart() != nil:
		p, err = d.Start(gen, c.GetStart())
	case c.GetPause() != nil:
		p, err = d.Pause(gen)
	case c.GetResume() != nil:
		p, err = d.Resume(gen)
	case c.GetCancel() != nil:
		p, err = d.Cancel(gen)
	default:
		s.notSent(c, wire.NotSentOther, codeInvalid)
		return true
	}
	if err != nil {
		s.reply(cc2.Reply(c.GetCommandId(), err))
		return true
	}
	s.await(c, p)
	return true
}

// upload downloads the file of one attempt, checks it, and only then writes it to the
// printer. ctx ends with an emergency stop until the writing starts.
func (s *session) upload(ctx context.Context, c *wire.PrinterCommand) *wire.PrinterReply {
	id, gen, up := c.GetCommandId(), c.GetLocalLinkGen(), c.GetUpload()
	link, _ := s.l.now()
	if link.GetLocalLinkGen() != gen { // not worth a download
		return wire.PrinterNotSent(id, wire.NotSentGeneration, codeGeneration)
	}
	control, storage := s.l.controlled()
	if !control {
		return wire.PrinterNotSent(id, wire.NotSentReadOnly, codeReadOnly)
	}
	file, err := cc2.Fetch(ctx, up, cc2.FetchOptions{TrustedStorage: storage})
	s.give.Lock()
	stopped := ctx.Err() != nil
	s.preempt = nil
	s.give.Unlock()
	if err == nil {
		defer file.Close()
	}
	if stopped {
		return wire.PrinterNotSent(id, wire.NotSentOther, codeStop)
	}
	if err != nil {
		r := cc2.Reply(id, err)
		if r.GetNotSentReason() == wire.NotSentUntrusted {
			s.l.set(func() { s.l.untrusted = true })
		}
		return r
	}
	s.l.set(func() { s.l.untrusted = false })
	// The driver checks the session, control and the generation again before its first
	// write: see line.mayWrite.
	return cc2.Reply(id, s.l.driver.Upload(s.ctx, gen, file, file.Filename, file.Size))
}
