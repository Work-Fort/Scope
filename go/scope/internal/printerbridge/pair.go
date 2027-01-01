// SPDX-License-Identifier: Apache-2.0

package printerbridge

import (
	"context"
	"errors"
	"slices"

	"github.com/Work-Fort/Replicator/pkg/driver"
	"github.com/Work-Fort/Replicator/pkg/driver/cc2"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// What a printer said when a new access code was tried. The old one stays then.
var (
	ErrCodeRefused = errors.New("the printer refused the access code")
	ErrUnreachable = errors.New("the printer can't be reached")
	ErrOther       = errors.New("a different printer answered")
	ErrBusy        = errors.New("too many programs are connected to the printer")
	ErrStopped     = errors.New("stopped before it was saved")
)

// trial is an access code that is being tried.
type trial struct {
	cancel context.CancelFunc
	done   chan struct{} // closed once its connection is
}

// UpdateCode replaces a printer's access code once the printer has taken the new one. It
// never trusts another device: that is for ConnectAgain.
func (b *Bridge) UpdateCode(ctx context.Context, id, code string) error {
	return b.pairAgain(ctx, id, code, func(_ context.Context, p printer) (printer, error) { return p, nil })
}

// SaveCode replaces a printer's access code without trying it, for one that is turned off.
func (b *Bridge) SaveCode(id, code string) error {
	if code == "" {
		return ErrAccessCode
	}
	b.saving.Lock()
	defer b.saving.Unlock()
	p, ok := b.find(id)
	if !ok {
		return ErrNoPrinter
	}
	return b.repair(p, code)
}

// ConnectAgain trusts the device that answers at the printer's address now in place of the
// one that was paired, once it has taken the access code. Only the user can say that it is
// theirs. To the fort it stays the same printer. For a Bambu Lab printer that is another
// certificate for the same serial number, as in the driver's own Repair: one with another
// serial number is another printer, which the user adds.
func (b *Bridge) ConnectAgain(ctx context.Context, id, code string) error {
	return b.pairAgain(ctx, id, code, func(ctx context.Context, p printer) (printer, error) {
		if p.bambu() {
			who, err := b.pairBambu(ctx, p.Host, p.Serial)
			switch {
			case errors.Is(err, driver.ErrSerialMismatch):
				return p, ErrOther
			case err != nil:
				return p, ErrUnreachable
			}
			p.CertSHA256, p.SPKISHA256 = who.CertSHA256, who.SPKISHA256
			return p, nil
		}
		wait := b.o.driver.ProbeTimeout
		if wait <= 0 {
			wait = cc2.DefaultProbeTimeout
		}
		ctx, cancel := context.WithTimeout(ctx, wait)
		defer cancel()
		who, err := cc2.ProbeHost(ctx, p.Host, b.o.driver.Discovery)
		if err != nil || who.SerialNumber == "" {
			return p, ErrUnreachable
		}
		b.mu.Lock()
		defer b.mu.Unlock()
		if slices.ContainsFunc(b.printers, func(o printer) bool { return o.ID != p.ID && o.Driver == p.Driver && o.Serial == who.SerialNumber }) {
			return p, ErrOther // it is paired as another one
		}
		p.Serial = who.SerialNumber
		return p, nil
	})
}

// pairAgain tries code, and saves it if the printer takes it. identify returns the
// printer with what to trust from then on. The printer's own connection
// pauses meanwhile, as both have the same place among the few that the printer has.
// Whatever else stops the printer, such as the end of sharing, ends the trial at once.
func (b *Bridge) pairAgain(ctx context.Context, id, code string, identify func(context.Context, printer) (printer, error)) error {
	if code == "" {
		return ErrAccessCode
	}
	ctx, cancel := context.WithTimeout(ctx, b.o.timing.try)
	defer cancel()
	t := &trial{cancel: cancel, done: make(chan struct{})}

	b.saving.Lock()
	p, ok := b.find(id)
	if !ok {
		b.saving.Unlock()
		return ErrNoPrinter
	}
	b.stop(id)
	b.mu.Lock()
	b.trials[id] = t
	if b.ctx != nil {
		defer context.AfterFunc(b.ctx, cancel)()
	}
	b.mu.Unlock()
	b.saving.Unlock()
	b.changed()

	p, err := identify(ctx, p)
	host := p.Host
	if err == nil {
		host, err = b.try(ctx, p, code)
	}
	close(t.done)

	b.saving.Lock()
	defer b.saving.Unlock()
	b.mu.Lock()
	mine := b.trials[id] == t
	if mine {
		delete(b.trials, id)
	}
	b.mu.Unlock()
	if !mine {
		return ErrStopped // who stopped it has the printer now
	}
	if err == nil && ctx.Err() != nil {
		err = ErrStopped // the user closed the window
	}
	now, ok := b.find(id)
	if !ok {
		return ErrNoPrinter
	}
	if err != nil {
		if now.Shared {
			b.start(now)
		}
		b.changed()
		return err
	}
	now.Serial, now.CertSHA256, now.SPKISHA256, now.Host = p.Serial, p.CertSHA256, p.SPKISHA256, host
	return b.repair(now, code)
}

// repair saves p with code, and connects it if it is shared. The caller holds saving.
func (b *Bridge) repair(p printer, code string) error {
	restart := func() {
		if now, ok := b.find(p.ID); ok && now.Shared {
			b.start(now)
		}
		b.changed()
	}
	b.stop(p.ID)
	defer restart()
	// The fort gets the name.
	if _, err := checkName(p.Name, p.Host, p.Serial, code); err != nil {
		return err
	}
	before, had, err := b.o.Secrets.Get(secretKey(p.ID))
	if err != nil {
		return err
	}
	old, _ := b.find(p.ID)
	if err := b.o.Secrets.Set(secretKey(p.ID), code); err != nil {
		return err
	}
	if err := b.keep(p); err != nil {
		// As it will be after a restart: a new serial number never has the old code, and
		// the old one never the new.
		b.keep(old)
		if had {
			err = errors.Join(err, b.o.Secrets.Set(secretKey(p.ID), before))
		}
		return err
	}
	return nil
}

// try connects to p with code, which only goes to the device with p's serial number or
// certificate, and returns the address where that was.
func (b *Bridge) try(ctx context.Context, p printer, code string) (host string, err error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	d, err := b.newDevice(p, code, b.o.timing.retry, nil)
	if err != nil {
		return "", err
	}
	verdict, known, failures := ErrUnreachable, false, 0
	d.Run(ctx, func(u *wire.PrinterLink, cause error) {
		if known || ctx.Err() != nil {
			return
		}
		reason := u.GetLink().GetReason()
		switch {
		case wire.PrinterLinkUp(u):
			verdict, known = nil, true
		case reason == "unauthorized":
			verdict, known = ErrCodeRefused, true
		case reason == "too_many_clients":
			verdict, known = ErrBusy, true
		case cause != nil:
			verdict = ErrUnreachable
			if reason == driver.CodeSerial {
				verdict = ErrOther
			}
			// From the second time on the driver looks for the printer on the network.
			failures++
			known = failures > 1
		}
		if known {
			cancel()
		}
	}, nil)
	return d.Host(), verdict
}
