// SPDX-License-Identifier: Apache-2.0

package printerbridge

import (
	"context"
	"errors"
	"math/rand/v2"
	"sync"
	"time"

	"github.com/Work-Fort/Replicator/pkg/driver"
	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// line is a shared printer's two connections: the driver's to the printer, and the
// sessions with Replicator, one after the other. Each reconnects by itself.
type line struct {
	b      *Bridge
	p      printer
	driver device // nil without an access code
	cancel context.CancelFunc
	work   sync.WaitGroup

	// wake has a value when there may be something to tell Replicator.
	wake chan struct{}

	asking  sync.Mutex // one askControl at a time, so that the last one counts
	mu      sync.Mutex
	control bool
	storage []string
	// live: a session may give commands. It is off before the session's commands are
	// waited for, and the next session starts only after them, so that no command of an
	// earlier one is ever written to the printer.
	live bool
	// modeOff: the printer takes no command as its Developer Mode is off.
	modeOff   bool
	link      *wire.PrinterLink // the driver's last news
	telemetry *wire.PrinterTelemetry
	local     State // the printer's side: Connected, or why not
	fort      State // the same for the fort's side
	untrusted bool
}

// newLine connects p until close, or ctx ends.
func (b *Bridge) newLine(ctx context.Context, p printer) *line {
	ctx, cancel := context.WithCancel(ctx)
	l := &line{b: b, p: p, cancel: cancel, wake: make(chan struct{}, 1), control: p.Control, storage: p.Storage, local: Connecting, fort: Connecting}
	code, ok, err := b.o.Secrets.Get(secretKey(p.ID))
	if err != nil || !ok {
		b.o.Log.Error("3D printers: no access code", "printer_id", p.ID, "error", err)
		l.local = PrinterCode
		return l
	}
	if l.driver, err = b.newDevice(p, code, 0, l.mayWrite); err != nil {
		b.o.Log.Error("3D printers: a printer can't be connected", "printer_id", p.ID, "error", err)
		l.local = PrinterOffline
		return l
	}
	l.link = l.driver.Link()
	secret := func(s string) bool { return holds(s, p.Host, p.Serial, code, l.driver.Host()) }
	l.work.Go(func() {
		l.driver.Run(ctx, l.onLink, func(t *wire.PrinterTelemetry) { l.onTelemetry(t, secret) })
	})
	l.work.Go(func() { l.connect(ctx) })
	return l
}

// close ends both connections, and returns when that is done. What Replicator asked for
// and was not written to the printer never will be.
func (l *line) close() {
	l.cancel()
	l.work.Wait()
}

// mayWrite is asked by the driver right before its first write of every command.
func (l *line) mayWrite() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.control && l.live
}

func (l *line) setLive(on bool) {
	l.mu.Lock()
	l.live = on
	l.mu.Unlock()
	if on { // without a session the fort's state counts
		l.askControl()
	}
}

// askControl has the page hear whether the printer's Developer Mode is in the way. The
// driver tells its changes, but not when control or a session begins or ends.
func (l *line) askControl() {
	if l.driver == nil {
		return
	}
	l.asking.Lock()
	defer l.asking.Unlock()
	off := wire.PrinterModeOff(l.driver.Link())
	l.set(func() { l.modeOff = off })
}

func (l *line) setControl(on bool, storage []string) {
	l.mu.Lock()
	l.control, l.storage, l.untrusted = on, storage, false
	l.mu.Unlock()
	l.askControl()
	l.news()
}

func (l *line) controlled() (on bool, storage []string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.control, l.storage
}

func (l *line) news() {
	select {
	case l.wake <- struct{}{}:
	default:
	}
}

// set changes the line's own state, and tells the page if the user can see that.
func (l *line) set(edit func()) {
	l.mu.Lock()
	before, untrusted, bridged := l.stateLocked(), l.untrusted, l.bridgedLocked()
	edit()
	same := before == l.stateLocked() && untrusted == l.untrusted && bridged == l.bridgedLocked()
	l.mu.Unlock()
	if !same {
		l.b.changed()
	}
}

// stateLocked: what is wrong with the printer comes first, as the user can do something
// about that here.
func (l *line) stateLocked() State {
	for _, s := range []State{l.local, l.fort} {
		if s != Connected && s != Connecting {
			return s
		}
	}
	switch {
	case l.local != Connected || l.fort != Connected:
		return Connecting
	case l.control && l.modeOff: // nothing is wrong with one that is only watched
		return DeveloperModeOff
	}
	return Connected
}

// bridgedLocked: the fort didn't refuse the printer, and has it from nobody else.
func (l *line) bridgedLocked() bool {
	return l.fort != SignedOut && l.fort != NotAllowed && l.fort != Replaced
}

func (l *line) status() (s State, untrusted, bridged bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.stateLocked(), l.untrusted, l.bridgedLocked()
}

// onLink gets every change of the connection to the printer, from the driver.
func (l *line) onLink(u *wire.PrinterLink, cause error) {
	state := l.local
	switch reason := u.GetLink().GetReason(); {
	case wire.PrinterLinkUp(u):
		state = Connected
		l.b.moved(l.p.ID, l.driver.Host())
	case reason == driver.CodeSerial:
		state = PrinterChanged
	case reason == "unauthorized":
		state = PrinterCode
	case reason == "too_many_clients":
		state = PrinterBusy
	case cause != nil:
		state = PrinterOffline
		// The cause can have the address: it is for this computer's log only, which the
		// user can send to somebody, so the code has to do.
		l.b.o.Log.Info("3D printers: no connection to a printer", "printer_id", l.p.ID, "reason", reason)
	}
	l.set(func() { l.link, l.local = u, state })
	l.askControl()
	l.news()
}

func (l *line) onTelemetry(t *wire.PrinterTelemetry, secret func(string) bool) {
	wire.CleanPrinterTelemetry(t, secret, looksLikeDevice)
	l.mu.Lock()
	l.telemetry = t
	l.mu.Unlock()
	l.news()
}

// now is what there is to tell Replicator. Whether control is allowed is the user's
// choice, and not the driver's view of it, which has the session in it. Whether the printer
// takes control is the driver's to say, at this moment: Replicator offers none without it.
func (l *line) now() (*wire.PrinterLink, *wire.PrinterTelemetry) {
	u := l.driver.Link() // asks mayWrite, so not with mu held
	l.mu.Lock()
	defer l.mu.Unlock()
	return wire.PrinterLinkWith(u, l.control), l.telemetry
}

// Replicator's own close codes, and those of Proxy.Dial for a refused request.
const (
	closeReplaced     = 4409
	closeUnauthorized = 4401
	closeForbidden    = 4403
)

// fortState is what the end of a session, or of a connect, means for the user.
func fortState(err error) State {
	var closed *websocket.CloseError
	if errors.As(err, &closed) {
		switch closed.Code {
		case closeReplaced:
			return Replaced
		case closeUnauthorized:
			return SignedOut
		case closeForbidden, websocket.ClosePolicyViolation:
			return NotAllowed
		}
	}
	return FortOffline
}

// connect keeps a session with Replicator until ctx ends, or the user connects the same
// printer elsewhere.
func (l *line) connect(ctx context.Context) {
	t, o := l.b.o.timing, l.b.o
	backoff := t.minBackoff
	for ctx.Err() == nil {
		state, wait := Connecting, t.recheck
		switch {
		case !o.SignedIn(ctx, l.p.Fort):
			state = SignedOut
		case !o.HasService(ctx, l.p.Fort):
			state = NoService
		default:
			ws, err := o.Dial(ctx, l.p.Fort)
			started := time.Now()
			if err == nil {
				err = l.serve(ctx, ws)
			}
			if ctx.Err() != nil {
				return
			}
			if time.Since(started) >= t.healthy {
				backoff = t.minBackoff
			}
			state = fortState(err)
			if state == NotAllowed {
				backoff = t.maxBackoff // until an admin changes that
			}
			// Without the error's own words: they can be the peer's.
			o.Log.Info("3D printers: not connected to the Fort", "printer_id", l.p.ID, "state", string(state))
			// Not all at once after a restart of the fort: between half of it and all.
			wait = backoff/2 + rand.N(backoff/2+1)
			backoff = min(2*backoff, t.maxBackoff)
		}
		l.set(func() { l.fort = state })
		if state == Replaced {
			return // else the two would take turns; the user can share it here again
		}
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		}
	}
}
