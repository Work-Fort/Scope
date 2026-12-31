// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"crypto/rand"
	"errors"
	"net"
	"slices"
	"sync"
	"time"
)

// ListenEnv names the address of the TCP bridge for containers on this computer,
// such as 127.0.0.1:15555 or the container host gateway, for "adb connect".
// Without it nothing listens.
const ListenEnv = "WORKFORT_DEVICE_BRIDGE_LISTEN"

// localLoan is the owner's consent that containers on this computer use a phone. A
// connection to the listener doesn't say who it is from, so without a loan nothing
// answers. It lasts for this session of the app at most.
type localLoan struct {
	lease *Lease
	// ctx ends with the loan; so do its streams.
	ctx context.Context
	end context.CancelFunc
}

// endLoan runs with s.mu held, in a change.
func (s *shared) endLoan(id string) {
	if loan := s.loans[id]; loan != nil {
		loan.end()
		delete(s.loans, id)
	}
}

func (s *shared) loanOf(id string) *localLoan {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loans[id]
}

// loanCheck is how often a loan's end is compared with the clock. A timer would
// stand still while the computer sleeps.
const loanCheck = time.Second

// LendLocally lends a phone to the containers on this computer, until d is over, it
// is taken back, unplugged or turned off, or the fort leases it.
func (b *Bridge) LendLocally(localID string, d Duration) error {
	if d.Seconds == 0 && !d.UntilRevoked {
		return errNoDuration
	}
	lease := &Lease{LeaseID: "local-" + rand.Text(), Lessee: "local containers", UntilRevoked: d.UntilRevoked, Local: true}
	var end time.Time
	if !d.UntilRevoked {
		end = after(time.Now(), d.Seconds)
		text := end.Format(time.RFC3339)
		lease.ExpiresAt = &text
	}
	var loan *localLoan
	b.shared.change(func(st *Status) {
		i := slices.IndexFunc(st.Devices, func(d DeviceStatus) bool { return d.LocalID == localID })
		if i < 0 || !b.shared.switches.shares(localID) || st.LocalListen == nil || st.Devices[i].Kind != adbKind || st.Devices[i].Lease != nil {
			return
		}
		loan = &localLoan{lease: lease}
		loan.ctx, loan.end = context.WithCancel(b.shared.gateLocked(localID))
		b.shared.loans[localID] = loan
	})
	if loan == nil {
		return loanChanged(noun(localID))
	}
	if !d.UntilRevoked {
		go func() {
			tick := time.NewTicker(loanCheck)
			defer tick.Stop()
			for time.Now().Before(end) {
				select {
				case <-loan.ctx.Done():
					return
				case <-tick.C:
				}
			}
			b.shared.change(func(*Status) {
				if b.shared.loans[localID] == loan {
					b.shared.endLoan(localID)
				}
			})
		}()
	}
	return nil
}

// TakeBackLocally ends the loan to local containers and cuts its streams.
func (b *Bridge) TakeBackLocally(localID string) {
	b.shared.change(func(*Status) { b.shared.endLoan(localID) })
}

// openFree opens the first phone that is lent to local containers and has no
// stream. The stream must end with the loan.
func (b *Bridge) openFree(ctx context.Context) (string, Link, *localLoan) {
	devices, _ := b.transport.List()
	for _, d := range devices {
		loan := b.shared.loanOf(d.LocalID)
		if loan == nil || d.Kind != adbKind {
			continue
		}
		link, err := openDevice(ctx, b.transport, d.LocalID, b.timing.open)
		if err == nil {
			return d.LocalID, link, loan
		}
		if errors.Is(err, ErrInUse) || ctx.Err() != nil {
			continue // nothing is wrong with the phone
		}
		b.log.Warn("device bridge: cannot open", "device", d.LocalID, "error", err)
		b.shared.setOpenError(d.LocalID, err)
	}
	return "", nil, nil
}

// relay joins one TCP connection and one phone until either ends or ctx does.
func (b *Bridge) relay(ctx context.Context, tcp net.Conn) {
	defer tcp.Close()
	id, link, loan := b.openFree(ctx)
	if link == nil {
		b.log.Info("device bridge: local connection refused, no phone is lent to local containers and free")
		return
	}
	cut := func() { link.Close(); tcp.Close() }
	defer context.AfterFunc(ctx, cut)()
	defer context.AfterFunc(loan.ctx, cut)()
	b.shared.setHeld(id, Holder{}, false)
	b.shared.addLocal(id, 1)
	defer b.shared.addLocal(id, -1)

	var toPhone sync.WaitGroup
	toPhone.Go(func() {
		buf := make([]byte, 64<<10)
		for {
			n, err := tcp.Read(buf)
			// The link keeps what it is given, so it gets a copy.
			if n > 0 && !link.Write(ctx, append([]byte(nil), buf[:n]...)) {
				return // the link's last event says why
			}
			if err != nil {
				link.Close()
				return
			}
		}
	})
	for ev := range link.Events() {
		if ev.Closed != "" {
			if ev.Error != "" {
				b.log.Warn("device bridge: local stream failed", "device", id, "error", ev.Error)
				b.shared.setError(id, linkErrorText(id, ev.Error))
			}
			break
		}
		b.shared.clearError(id)
		if _, err := tcp.Write(ev.Data); err != nil {
			break
		}
	}
	cut()
	toPhone.Wait()
}

// serveLocal relays each connection, until ctx ends and all of them are cut.
func (b *Bridge) serveLocal(ctx context.Context, l net.Listener) {
	defer context.AfterFunc(ctx, func() { l.Close() })()
	var relays sync.WaitGroup
	defer relays.Wait()
	for ctx.Err() == nil {
		tcp, err := l.Accept()
		if err != nil {
			if ctx.Err() == nil {
				b.log.Warn("device bridge: local accept failed", "error", err)
				sleep(ctx, 200*time.Millisecond, nil, nil)
			}
			continue
		}
		relays.Go(func() { b.relay(ctx, tcp) })
	}
}

// runLocal listens while phones are on.
func (b *Bridge) runLocal(ctx context.Context, addr string) {
	listening := func(at *string) { b.shared.change(func(st *Status) { st.LocalListen = at }) }
	for ctx.Err() == nil {
		on, changed := b.shared.phonesOn()
		if on.Err() != nil {
			sleep(ctx, time.Hour, changed, nil)
			continue
		}
		l, err := net.Listen("tcp", addr)
		if err != nil {
			b.log.Warn("device bridge: cannot listen", "address", addr, "error", err)
			sleep(ctx, notReadyRecheck, changed, nil)
			continue
		}
		at := l.Addr().String()
		listening(&at)
		live, stop := context.WithCancel(on)
		unlink := context.AfterFunc(ctx, stop)
		b.serveLocal(live, l)
		unlink()
		stop()
		l.Close()
		listening(nil)
	}
}
