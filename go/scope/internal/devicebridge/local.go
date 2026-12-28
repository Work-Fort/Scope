// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"errors"
	"net"
	"sync"
	"time"
)

// ListenEnv names the address of the TCP bridge for containers on this computer,
// such as 127.0.0.1:15555 or the container host gateway, for "adb connect".
// Without it nothing listens.
const ListenEnv = "WORKFORT_DEVICE_BRIDGE_LISTEN"

func (b *Bridge) setStreaming(id string, streaming bool) {
	b.shared.change(func(st *Status) {
		for i := range st.Devices {
			if st.Devices[i].LocalID == id {
				st.Devices[i].Streaming = streaming
			}
		}
	})
}

// openFree opens the first phone without a stream.
func (b *Bridge) openFree(ctx context.Context) (string, Link) {
	devices, _ := b.transport.List()
	for _, d := range devices {
		link, err := openDevice(ctx, b.transport, d.LocalID, b.timing.open)
		if err == nil {
			return d.LocalID, link
		}
		if errors.Is(err, ErrInUse) || ctx.Err() != nil {
			continue // nothing is wrong with the phone
		}
		b.log.Warn("device bridge: cannot open", "device", d.LocalID, "error", err)
		b.shared.setError(d.LocalID, openErrorText(err))
	}
	return "", nil
}

// relay joins one TCP connection and one phone until either ends or ctx does.
func (b *Bridge) relay(ctx context.Context, tcp net.Conn) {
	defer tcp.Close()
	id, link := b.openFree(ctx)
	if link == nil {
		b.log.Info("device bridge: local connection refused, no free device attached")
		return
	}
	cut := func() { link.Close(); tcp.Close() }
	defer context.AfterFunc(ctx, cut)()
	b.shared.setHeld(id, false)
	b.setStreaming(id, true)
	defer b.setStreaming(id, false)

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
				b.shared.setError(id, linkErrorText(ev.Error))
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
				sleep(ctx, 200*time.Millisecond, nil)
			}
			continue
		}
		relays.Go(func() { b.relay(ctx, tcp) })
	}
}

// runLocal listens while the bridge is on.
func (b *Bridge) runLocal(ctx context.Context, addr string) {
	listening := func(at *string) { b.shared.change(func(st *Status) { st.LocalListen = at }) }
	for ctx.Err() == nil {
		on, changed := b.shared.enabled()
		if on.Err() != nil {
			sleep(ctx, time.Hour, changed)
			continue
		}
		l, err := net.Listen("tcp", addr)
		if err != nil {
			b.log.Warn("device bridge: cannot listen", "address", addr, "error", err)
			sleep(ctx, notReadyRecheck, changed)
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
