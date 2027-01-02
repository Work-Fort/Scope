// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"encoding/binary"
	"errors"
	"net"
	"slices"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// The wire contract with Nexus (#workfort#1757, #workfort#1767):
//
//   - Scope pings every 15 s and gives up after 45 s without a frame. Closing the
//     socket unregisters every phone and drops its leases.
//   - Text frames are the JSON control frames of Work-Fort/Proto's
//     remote_device_tunnel.proto (internal/wire/devices.go). fence.go decides
//     which lease is current and which "stream_open" may use it.
//   - Binary frames are a big-endian uint32 stream ID and at most 256 KiB. A phone
//     has one active stream.
const (
	nexus           = "nexus"
	hive            = "hive"
	connectPath     = "/v1/remote-devices/connect"
	maxFramePayload = 256 << 10
	// maxMessage is far above what Nexus sends.
	maxMessage = 4 << 20

	minBackoff        = 2 * time.Second
	maxBackoff        = time.Minute
	healthyConnection = 30 * time.Second
	notReadyRecheck   = 10 * time.Second
	connectTimeout    = 20 * time.Second
	// openTimeout is shorter than the 5 s that Nexus waits for stream_ready, so
	// that Scope reports the failure first.
	openTimeout = 4 * time.Second
	// refreshAfter failed connects in a row the fort's services are fetched again.
	refreshAfter = 2
)

type registerDevice struct {
	LocalDevice
	// Busy: another program on the owner's computer has the device, or a local
	// container (advisory).
	Busy bool
}

func dataFrames(stream uint32, payload []byte) [][]byte {
	var out [][]byte
	for chunk := range slices.Chunk(payload, maxFramePayload) {
		out = append(out, append(binary.BigEndian.AppendUint32(make([]byte, 0, 4+len(chunk)), stream), chunk...))
	}
	return out
}

func splitDataFrame(frame []byte) (stream uint32, payload []byte, ok bool) {
	if len(frame) < 4 {
		return 0, nil, false
	}
	return binary.BigEndian.Uint32(frame), frame[4:], true
}

// timing is shorter in tests.
type timing struct{ ping, readDeadline, poll, open time.Duration }

var defaultTiming = timing{ping: 15 * time.Second, readDeadline: 45 * time.Second, poll: time.Second, open: openTimeout}

// Why a session ended, besides an error.
var (
	errDisabled = errors.New("the device bridge was turned off")
	errClosed   = errors.New("Compute closed the connection") //nolint:staticcheck // a name
	errSilent   = errors.New("no answer from Compute")
)

type message struct {
	kind int
	data []byte
}

type stream struct {
	localID string
	// deviceID is Nexus's. The stream belongs to the lease that was current when it
	// opened, and ends with it.
	deviceID string
	// ctx ends with the stream; so do a claim in progress and all forwarding.
	ctx    context.Context
	cancel context.CancelFunc
	link   Link // nil while the phone is being claimed
}

func (s *stream) cut() {
	s.cancel()
	if s.link != nil {
		s.link.Close()
	}
}

// opened is a claim that has finished, ended a link that has. They name the
// stream itself, as Nexus may use an ID again.
type opened struct {
	id     uint32
	stream *stream
	link   Link
	err    error
}

type ended struct {
	id     uint32
	stream *stream
	reason CloseReason
	text   string
}

// cutRequest ends the streams of a loan that was taken back.
type cutRequest struct{ deviceID, leaseID string }

// session is one connection to Nexus. Its fields belong to run's goroutine,
// except ctx, out and events.
type session struct {
	b      *Bridge
	ws     *websocket.Conn
	timing timing

	ctx context.Context
	end context.CancelCauseFunc
	// out is written by one goroutine. It is short on purpose: when the network
	// is slower than a phone, the phone has to wait.
	out    chan message
	events chan any
	work   sync.WaitGroup

	devices []LocalDevice
	// offered are the devices that are on, with their gates when they were offered.
	offered    []LocalDevice
	gates      map[string]context.Context
	registered []registerDevice // as in the last "register"; nil before it
	fence      *fence
	streams    map[uint32]*stream
	// opens is, by local ID, the end of the last claim's goroutine.
	opens map[string]chan struct{}
}

// runSession serves a connection until Nexus closes it, stays silent, or on ends
// when nothing is to be shared any more. No stream is left when it returns.
func (b *Bridge) runSession(on context.Context, ws *websocket.Conn, t timing) error {
	s := &session{
		b: b, ws: ws, timing: t,
		out: make(chan message, 8), events: make(chan any),
		fence: newFence(), streams: map[uint32]*stream{}, opens: map[string]chan struct{}{},
	}
	s.ctx, s.end = context.WithCancelCause(on)
	defer ws.Close()

	in := make(chan message)
	s.work.Go(func() { s.readLoop(in) })
	s.work.Go(s.writeLoop)
	s.serve(in)

	// USB first, then the goodbye, which may take a moment on a bad network.
	for _, st := range s.streams {
		st.cut()
	}
	s.streams = nil
	err := context.Cause(s.ctx)
	if on.Err() != nil {
		err = errDisabled
		_ = ws.WriteControl(websocket.CloseMessage, nil, time.Now().Add(time.Second))
	}
	s.end(err)
	ws.Close()
	s.work.Wait()
	b.shared.change(func(st *Status) { st.Devices = plainStatus(s.devices) })
	return err
}

func (s *session) readLoop(in chan<- message) {
	s.ws.SetReadLimit(maxMessage)
	// Only the wait for Nexus counts, not the time a phone needs to take data.
	alive := func() { _ = s.ws.SetReadDeadline(time.Now().Add(s.timing.readDeadline)) }
	s.ws.SetPongHandler(func(string) error { alive(); return nil })
	pong := s.ws.PingHandler()
	s.ws.SetPingHandler(func(data string) error { alive(); return pong(data) })
	for {
		alive()
		kind, data, err := s.ws.ReadMessage()
		if err != nil {
			var timeout net.Error
			var closed *websocket.CloseError
			switch {
			case errors.As(err, &timeout) && timeout.Timeout():
				err = errSilent
			case errors.As(err, &closed):
				err = errClosed
			}
			s.end(err)
			return
		}
		select {
		case in <- message{kind, data}:
		case <-s.ctx.Done():
			return
		}
	}
}

func (s *session) writeLoop() {
	ping := time.NewTicker(s.timing.ping)
	defer ping.Stop()
	for {
		m := message{kind: websocket.PingMessage}
		select {
		case <-s.ctx.Done():
			return
		case <-ping.C:
		case m = <-s.out:
		}
		_ = s.ws.SetWriteDeadline(time.Now().Add(s.timing.readDeadline))
		if err := s.ws.WriteMessage(m.kind, m.data); err != nil {
			s.end(err)
			return
		}
	}
}

// send waits for room, until ctx ends.
func (s *session) send(ctx context.Context, m message) {
	select {
	case s.out <- m:
	case <-ctx.Done():
	}
}

func (s *session) control(data []byte, err error) {
	if err != nil {
		s.end(err)
		return
	}
	s.send(s.ctx, message{websocket.TextMessage, data})
}

func (s *session) closeStream(id uint32, why CloseReason) {
	s.control(wire.StreamClose(id, string(why)))
}

func (s *session) serve(in <-chan message) {
	devices, _ := s.b.transport.List()
	s.setDevices(devices)
	s.publish()
	s.b.checkHeld(s.offered)
	s.register()

	poll := time.NewTicker(s.timing.poll)
	defer poll.Stop()
	for s.ctx.Err() == nil {
		select {
		case <-s.ctx.Done():
		case <-poll.C:
			s.scan()
		case <-s.b.rescan:
			s.scan()
		case c := <-s.b.cuts:
			s.takenBack(c)
		case e := <-s.events:
			s.onEvent(e)
		case m := <-in:
			switch m.kind {
			case websocket.BinaryMessage:
				s.onData(m.data)
			case websocket.TextMessage:
				f, err := wire.ReadDeviceFrame(m.data)
				if err != nil {
					s.b.log.Warn("device bridge: bad control frame", "error", err)
					continue
				}
				s.onFrame(f)
				s.publish()
			}
		}
	}
}

// scan looks for devices that came or went, or were turned on or off.
func (s *session) scan() {
	// What the last scan found, so that Nexus hears why the last device is gone before the
	// tunnel closes.
	s.b.shared.attach(s.devices)
	if s.ctx.Err() != nil {
		return
	}
	devices, err := s.b.transport.List()
	if err != nil {
		devices = s.devices // one of them may have been turned off
	}
	of := map[uint32]string{}
	for id, st := range s.streams {
		of[id] = st.localID
	}
	gone := s.setDevices(devices)
	s.publish()
	s.b.checkHeld(s.offered)
	s.register()
	for _, id := range gone {
		why := Unplugged
		if slices.ContainsFunc(devices, func(d LocalDevice) bool { return d.LocalID == of[id] }) || !s.b.shared.kindOn(kindOf(of[id])) {
			why = EOF // turned off
		}
		s.closeStream(id, why)
	}
}

func (s *session) publish() {
	devices := plainStatus(s.devices)
	for i := range devices {
		d := &devices[i]
		for id, registered := range s.fence.devices {
			if registered.LocalID == d.LocalID {
				d.DeviceID = &id
				if l, ok := s.fence.leases[id]; ok {
					d.Lease = newLease(l.DeviceLease)
				}
			}
		}
		for _, st := range s.streams {
			d.tunneled = d.tunneled || st.localID == d.LocalID && st.link != nil
		}
	}
	s.b.shared.change(func(st *Status) {
		st.Connection, st.Error, st.Devices, st.Shells = Connected, nil, devices, s.b.shellState()
	})
}

// register tells Nexus the phones, unless it has exactly that list already.
func (s *session) register() {
	status := s.b.shared.snapshot()
	list := make([]registerDevice, 0, len(s.offered))
	for _, d := range s.offered {
		busy := slices.ContainsFunc(status.Devices, func(o DeviceStatus) bool {
			return o.LocalID == d.LocalID && (o.Busy || o.Lease != nil && o.Lease.Local)
		})
		// Not for the fort. A pointer is never equal to the last one, either.
		d.Browser, d.PageTitle, d.PageOrigin, d.Problem = nil, "", "", ""
		list = append(list, registerDevice{d, busy})
	}
	if s.registered != nil && slices.Equal(list, s.registered) {
		return
	}
	s.registered = list
	devices := make([]wire.Device, 0, len(list))
	for _, d := range list {
		devices = append(devices, wire.Device{LocalID: d.LocalID, Kind: d.Kind, Serial: d.Serial, Label: d.Label, Busy: d.Busy, SessionOnly: d.SessionOnly})
	}
	s.control(wire.RegisterDevices(devices))
}

// setDevices returns the streams it cut because their device is gone or off.
func (s *session) setDevices(devices []LocalDevice) (gone []uint32) {
	before := s.gates
	s.devices, s.offered, s.gates = devices, nil, map[string]context.Context{}
	for _, d := range devices {
		g := s.b.shared.gate(d.LocalID)
		if g.Err() != nil || !d.usable() {
			continue
		}
		if old := before[d.LocalID]; old != nil && old.Err() != nil {
			// Off and on again since the last time: its lease has to end first.
			s.b.Rescan()
			continue
		}
		s.offered = append(s.offered, d)
		s.gates[d.LocalID] = g
	}
	return s.cutStreams(s.fence.offer(s.offered))
}

// cutStreams cuts the streams of these devices, whose leases have ended.
func (s *session) cutStreams(deviceIDs []string) (cut []uint32) {
	for id, st := range s.streams {
		if slices.Contains(deviceIDs, st.deviceID) {
			st.cut()
			delete(s.streams, id)
			cut = append(cut, id)
		}
	}
	slices.Sort(cut)
	return cut
}

// leasesEnded doesn't wait for Nexus to close the streams.
func (s *session) leasesEnded(deviceIDs []string) {
	for _, id := range s.cutStreams(deviceIDs) {
		s.closeStream(id, EOF)
	}
}

func (s *session) onFrame(f wire.DeviceFrame) {
	switch f.Type {
	case "registered":
		s.leasesEnded(s.fence.registered(f.Devices))
	case "lease_updated":
		s.leasesEnded(s.fence.leaseUpdated(f.DeviceID, f.Generation, f.Lease))
	case "stream_open":
		s.openStream(f)
	case "stream_close":
		if st := s.streams[f.StreamID]; st != nil {
			st.cut()
			delete(s.streams, f.StreamID)
			s.b.log.Info("device bridge: stream closed by Nexus", "stream", f.StreamID, "reason", f.Reason)
		}
	case "error":
		s.b.log.Warn("device bridge: Nexus error", "code", f.Code, "message", f.Message)
	}
}

// takenBack ends the loan, unless Nexus has made another one since.
func (s *session) takenBack(c cutRequest) {
	if l, ok := s.fence.leases[c.deviceID]; ok && l.LeaseID == c.leaseID {
		s.leasesEnded(s.fence.end(c.deviceID))
	}
	s.publish()
}

func (s *session) openStream(f wire.DeviceFrame) {
	id, deviceID := f.StreamID, f.DeviceID
	if !s.fence.admits(f) {
		s.b.log.Warn("device bridge: stream_open is not for the device's current lease", "device", deviceID, "lease", f.LeaseID, "generation", f.Generation)
		s.closeStream(id, StaleBinding)
		return
	}
	local := s.fence.devices[deviceID].LocalID
	gate := s.gates[local]
	if gate == nil || gate.Err() != nil { // turned off, and scan is on its way
		s.closeStream(id, StaleBinding)
		return
	}
	taken := s.streams[id] != nil
	for _, st := range s.streams {
		taken = taken || st.localID == local
	}
	if taken {
		s.b.log.Warn("device bridge: the device already has an active stream", "device", deviceID)
		s.closeStream(id, Failed)
		return
	}
	ctx, cancel := context.WithCancel(s.ctx)
	// Off doesn't wait for this goroutine, which may be waiting for the network.
	stop := context.AfterFunc(gate, cancel)
	context.AfterFunc(ctx, func() { stop() })
	st := &stream{localID: local, deviceID: deviceID, ctx: ctx, cancel: cancel}
	s.streams[id] = st
	previous, settled := s.opens[local], make(chan struct{})
	s.opens[local] = settled
	s.work.Go(func() {
		defer close(settled)
		if previous != nil {
			<-previous // a cancelled claim frees the phone only when it ends
		}
		var link Link
		err, limit := errRecipient, time.Now().Add(s.timing.open)
		asking, done := context.WithDeadline(ctx, limit)
		if kindOf(local) != ShellKind || s.b.mayUseShell(asking, local, f.Recipient) {
			link, err = openDevice(ctx, s.b.transport, local, time.Until(limit))
		}
		done()
		if ctx.Err() != nil {
			// Closed while claiming: nobody waits for the answer.
			if link != nil {
				link.Close()
			}
			return
		}
		select {
		case s.events <- opened{id, st, link, err}:
		case <-ctx.Done():
			if link != nil {
				link.Close()
			}
		}
	})
}

func (s *session) onEvent(e any) {
	switch e := e.(type) {
	case opened:
		s.onOpened(e)
	case ended:
		if e.text != "" {
			s.b.log.Warn("device bridge: stream failed", "stream", e.id, "device", e.stream.localID, "error", e.text)
			s.b.shared.setError(e.stream.localID, linkErrorText(e.stream.localID, e.text))
		}
		s.drop(e.id, e.stream, e.reason)
	}
	s.publish()
}

// drop ends a stream on our side, unless it has ended already.
func (s *session) drop(id uint32, st *stream, why CloseReason) {
	st.cut()
	if s.streams[id] == st {
		delete(s.streams, id)
		s.closeStream(id, why)
	}
}

func (s *session) onOpened(e opened) {
	if errors.Is(e.err, errRecipient) {
		s.b.log.Warn("device bridge: the shell is leased to somebody that the user didn't allow", "device", e.stream.localID, "stream", e.id)
		s.drop(e.id, e.stream, StaleBinding)
		return
	}
	if e.err != nil {
		s.b.log.Warn("device bridge: cannot open", "device", e.stream.localID, "stream", e.id, "error", e.err)
		s.b.shared.setOpenError(e.stream.localID, e.err)
		s.drop(e.id, e.stream, openCloseReason(e.err))
		return
	}
	if s.streams[e.id] != e.stream {
		e.link.Close()
		return
	}
	e.stream.link = e.link
	context.AfterFunc(e.stream.ctx, e.link.Close)
	s.b.shared.setHeld(e.stream.localID, Holder{}, false)
	s.control(wire.StreamReady(e.id))
	s.work.Go(func() { s.forward(e) })
}

// forward sends what the phone says straight to the writer, so that a phone
// which waits for us to read never blocks one we are writing to. Once the stream
// is cut, nothing more leaves, not even what was read before.
func (s *session) forward(e opened) {
	ctx, id := e.stream.ctx, e.stream.localID
	last := ended{id: e.id, stream: e.stream, reason: EOF}
	for {
		var ev LinkEvent
		open := false
		select {
		case <-ctx.Done():
			return
		case ev, open = <-e.link.Events():
		}
		if ev.Closed != "" {
			last.reason, last.text = ev.Closed, ev.Error
		}
		if !open || ev.Closed != "" {
			break
		}
		s.b.shared.clearError(id)
		for _, frame := range dataFrames(e.id, ev.Data) {
			s.send(ctx, message{websocket.BinaryMessage, frame})
		}
	}
	select {
	case s.events <- last:
	case <-ctx.Done():
	}
}

func (s *session) onData(frame []byte) {
	id, payload, ok := splitDataFrame(frame)
	st := s.streams[id]
	if !ok || st == nil || st.link == nil || len(payload) == 0 {
		return
	}
	// While the phone is slow, Nexus has to wait; the owner does not.
	written := make(chan struct{})
	go func() {
		defer close(written)
		// false: the link has ended, and forward reports why.
		st.link.Write(st.ctx, payload)
	}()
	for {
		select {
		case <-written:
			return
		case c := <-s.b.cuts:
			s.takenBack(c)
		}
	}
}

// ── Supervisor ──────────────────────────────────────────────────────

// plainStatus lists phones that Nexus doesn't know.
func plainStatus(devices []LocalDevice) []DeviceStatus {
	out := make([]DeviceStatus, 0, len(devices))
	for _, d := range devices {
		out = append(out, DeviceStatus{LocalDevice: d})
	}
	return out
}

// checkHeld marks the phones another program has, before anyone opens a stream.
func (b *Bridge) checkHeld(devices []LocalDevice) {
	for _, d := range devices {
		if b.shared.gate(d.LocalID).Err() != nil {
			continue
		}
		if by, held, known := b.transport.HeldByOther(d.LocalID); known {
			b.shared.setHeld(d.LocalID, by, held)
		}
	}
}

// showLocal lists the devices while there is no connection, for this computer only.
func (b *Bridge) showLocal() error {
	devices, err := b.transport.List()
	if err != nil {
		return err
	}
	b.shared.attach(devices)
	b.shared.change(func(st *Status) { st.Devices, st.Shells = plainStatus(devices), b.shellState() })
	b.checkHeld(devices)
	return nil
}

// sleep returns early when a switch changes, on a rescan, or when ctx ends.
// rescan may be nil.
func sleep(ctx context.Context, d time.Duration, changed, rescan <-chan struct{}) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
	case <-changed:
	case <-rescan:
	case <-ctx.Done():
	}
}

// supervise keeps the tunnel up while a device that is on is there, and only then.
func (b *Bridge) supervise(ctx context.Context) {
	backoff, failedConnects := b.minBackoff, 0
	for ctx.Err() == nil {
		on, changed := b.shared.enabled()
		if on.Err() != nil {
			backoff = b.minBackoff
			// What is off is listed too, so that it can be turned on.
			if err := b.showLocal(); err != nil {
				b.log.Debug("device bridge: cannot list the devices", "error", err)
			}
			idle := b.timing.poll
			if b.browsers == nil && !b.shared.kindOn(adbKind) && !b.shared.kindOn(SerialKind) && !b.shared.kindOn(ShellKind) {
				idle = time.Hour // nothing is listed
			}
			sleep(ctx, idle, changed, b.rescan)
			continue
		}
		_ = b.showLocal()
		if on.Err() != nil {
			continue // the last shared device is gone
		}
		if b.ready != nil {
			if state := b.ready(ctx); state == NoSession || state == NoNexus {
				b.shared.change(func(st *Status) { st.Connection = state })
				sleep(ctx, notReadyRecheck, changed, b.rescan)
				continue
			}
		}
		b.shared.change(func(st *Status) { st.Connection = Connecting })

		live, stop := context.WithCancel(on)
		unlink := context.AfterFunc(ctx, stop)
		started := time.Now()
		dialing, cancel := context.WithTimeout(live, connectTimeout)
		ws, err := b.nexus.Dial(dialing, nexus, connectPath)
		timedOut := dialing.Err() == context.DeadlineExceeded
		cancel()
		if err != nil {
			failedConnects++
			if timedOut {
				err = errors.New("connect timed out")
			}
		} else {
			failedConnects = 0
			err = b.runSession(live, ws, b.timing)
		}
		unlink()
		stop()
		if on.Err() != nil || ctx.Err() != nil {
			continue
		}
		if errors.Is(err, errClosed) || errors.Is(err, errSilent) {
			b.shared.change(func(st *Status) { st.Connection = Offline })
		} else {
			text := err.Error()
			b.log.Warn("device bridge: tunnel error", "error", text)
			b.shared.change(func(st *Status) { st.Connection, st.Error = Offline, &text })
		}
		if time.Since(started) >= healthyConnection {
			backoff = b.minBackoff
		}
		sleep(ctx, backoff, changed, b.rescan)
		backoff = min(backoff*2, maxBackoff)
		// Nexus may have moved: ask again before the next try.
		if failedConnects >= refreshAfter && on.Err() == nil && ctx.Err() == nil && b.refresh != nil {
			b.refresh(ctx)
		}
	}
}
