// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net"
	"slices"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// The wire contract with Nexus (#workfort#1757, #workfort#1767):
//
//   - Scope pings every 15 s and gives up after 45 s without a frame. Closing the
//     socket unregisters every phone and drops its leases.
//   - Text frames are JSON control frames: "register" (the full list, on connect
//     and on every change), "registered", "lease_updated", "stream_open" answered
//     by "stream_ready" or "stream_close", "stream_close", "error".
//   - Binary frames are a big-endian uint32 stream ID and at most 256 KiB. A phone
//     has one active stream.
const (
	nexus           = "nexus"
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
	// Busy: another program on the owner's computer has the phone (advisory).
	Busy bool `json:"busy,omitempty"`
}

type registerFrame struct {
	Type    string           `json:"type"`
	Devices []registerDevice `json:"devices"`
}

type streamFrame struct {
	Type     string      `json:"type"`
	StreamID uint32      `json:"stream_id"`
	Reason   CloseReason `json:"reason,omitempty"`
}

func streamReady(id uint32) streamFrame { return streamFrame{Type: "stream_ready", StreamID: id} }
func streamClose(id uint32, why CloseReason) streamFrame {
	return streamFrame{Type: "stream_close", StreamID: id, Reason: why}
}

// serverFrame is any control frame from Nexus; unknown types are ignored.
type serverFrame struct {
	Type    string `json:"type"`
	Devices []struct {
		ID      string `json:"id"`
		LocalID string `json:"local_id"`
		Serial  string `json:"serial"`
	} `json:"devices"`
	DeviceID string `json:"device_id"`
	// Lease is missing or null once the lease has ended.
	Lease    *Lease `json:"lease"`
	StreamID uint32 `json:"stream_id"`
	Reason   string `json:"reason"`
	Code     string `json:"code"`
	Message  string `json:"message"`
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
	errClosed   = errors.New("Nexus closed the connection") //nolint:staticcheck // a name
	errSilent   = errors.New("no answer from Nexus")
)

type message struct {
	kind int
	data []byte
}

type stream struct {
	localID string
	leaseID string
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

	devices    []LocalDevice
	registered []registerDevice // as in the last "register"; nil before it
	ids        map[string]string
	leases     map[string]*Lease
	streams    map[uint32]*stream
	// opens is, by local ID, the end of the last claim's goroutine.
	opens map[string]chan struct{}
}

// runSession serves a connection until Nexus closes it, stays silent, or on ends
// with the kill switch. No stream is left when it returns.
func (b *Bridge) runSession(on context.Context, ws *websocket.Conn, t timing) error {
	s := &session{
		b: b, ws: ws, timing: t,
		out: make(chan message, 8), events: make(chan any),
		ids: map[string]string{}, leases: map[string]*Lease{}, streams: map[uint32]*stream{}, opens: map[string]chan struct{}{},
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

func (s *session) control(frame any) {
	data, err := json.Marshal(frame)
	if err != nil {
		s.end(err)
		return
	}
	s.send(s.ctx, message{websocket.TextMessage, data})
}

func (s *session) serve(in <-chan message) {
	s.devices, _ = s.b.transport.List()
	s.publish()
	s.b.checkHeld(s.devices)
	s.register()

	poll := time.NewTicker(s.timing.poll)
	defer poll.Stop()
	for s.ctx.Err() == nil {
		select {
		case <-s.ctx.Done():
		case <-poll.C:
			if devices, err := s.b.transport.List(); err == nil {
				gone := s.setDevices(devices)
				s.publish()
				s.b.checkHeld(devices)
				s.register()
				for _, id := range gone {
					s.control(streamClose(id, Unplugged))
				}
			}
		case c := <-s.b.cuts:
			s.takenBack(c)
		case e := <-s.events:
			s.onEvent(e)
		case m := <-in:
			switch m.kind {
			case websocket.BinaryMessage:
				s.onData(m.data)
			case websocket.TextMessage:
				var f serverFrame
				if err := json.Unmarshal(m.data, &f); err != nil {
					s.b.log.Warn("device bridge: bad control frame", "error", err)
					continue
				}
				s.onFrame(f)
				s.publish()
			}
		}
	}
}

func (s *session) publish() {
	devices := plainStatus(s.devices)
	for i := range devices {
		d := &devices[i]
		for id, local := range s.ids {
			if local == d.LocalID {
				d.DeviceID, d.Lease = &id, s.leases[id]
			}
		}
		for _, st := range s.streams {
			d.Streaming = d.Streaming || st.localID == d.LocalID && st.link != nil
		}
	}
	s.b.shared.change(func(st *Status) {
		st.Connection, st.Error, st.Devices = Connected, nil, devices
	})
}

// register tells Nexus the phones, unless it has exactly that list already.
func (s *session) register() {
	status := s.b.shared.snapshot()
	list := make([]registerDevice, 0, len(s.devices))
	for _, d := range s.devices {
		busy := slices.ContainsFunc(status.Devices, func(o DeviceStatus) bool { return o.LocalID == d.LocalID && o.Busy })
		list = append(list, registerDevice{d, busy})
	}
	if s.registered != nil && slices.Equal(list, s.registered) {
		return
	}
	s.registered = list
	s.control(registerFrame{"register", list})
}

// setDevices returns the streams it cut because their phone is gone.
func (s *session) setDevices(devices []LocalDevice) (gone []uint32) {
	s.devices = devices
	present := func(id string) bool {
		return slices.ContainsFunc(devices, func(d LocalDevice) bool { return d.LocalID == id })
	}
	for id, local := range s.ids {
		if !present(local) {
			delete(s.ids, id)
			delete(s.leases, id)
		}
	}
	for id, st := range s.streams {
		if !present(st.localID) {
			st.cut()
			delete(s.streams, id)
			gone = append(gone, id)
		}
	}
	slices.Sort(gone)
	return gone
}

func (s *session) onFrame(f serverFrame) {
	switch f.Type {
	case "registered":
		clear(s.ids)
		for _, r := range f.Devices {
			i := slices.IndexFunc(s.devices, func(d LocalDevice) bool { return d.LocalID == r.LocalID })
			if i < 0 && r.Serial != "" {
				i = slices.IndexFunc(s.devices, func(d LocalDevice) bool { return d.Serial == r.Serial })
			}
			if i >= 0 {
				s.ids[r.ID] = s.devices[i].LocalID
			}
		}
		for id := range s.leases {
			if _, ok := s.ids[id]; !ok {
				delete(s.leases, id)
			}
		}
	case "lease_updated":
		if f.Lease != nil {
			s.leases[f.DeviceID] = f.Lease
			for _, st := range s.streams {
				if st.leaseID == "" && st.localID == s.ids[f.DeviceID] {
					st.leaseID = f.Lease.LeaseID
				}
			}
			return
		}
		if old := s.leases[f.DeviceID]; old != nil {
			delete(s.leases, f.DeviceID)
			s.cutLease(f.DeviceID, old.LeaseID)
		}
	case "stream_open":
		s.openStream(f.StreamID, f.DeviceID)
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

// cutLease ends a loan's streams without waiting for Nexus to close them.
func (s *session) cutLease(deviceID, leaseID string) {
	local, ok := s.ids[deviceID]
	if !ok {
		return
	}
	for id, st := range s.streams {
		if st.localID == local && st.leaseID == leaseID {
			st.cut()
			delete(s.streams, id)
			s.control(streamClose(id, EOF))
		}
	}
}

func (s *session) takenBack(c cutRequest) {
	s.cutLease(c.deviceID, c.leaseID)
	s.publish()
}

func (s *session) openStream(id uint32, deviceID string) {
	local, ok := s.ids[deviceID]
	if !ok {
		s.b.log.Warn("device bridge: stream_open for an unknown device", "device", deviceID)
		s.control(streamClose(id, Failed))
		return
	}
	taken := s.streams[id] != nil
	for _, st := range s.streams {
		taken = taken || st.localID == local
	}
	if taken {
		s.b.log.Warn("device bridge: the device already has an active stream", "device", deviceID)
		s.control(streamClose(id, Failed))
		return
	}
	ctx, cancel := context.WithCancel(s.ctx)
	st := &stream{localID: local, ctx: ctx, cancel: cancel}
	if l := s.leases[deviceID]; l != nil {
		st.leaseID = l.LeaseID
	}
	s.streams[id] = st
	previous, settled := s.opens[local], make(chan struct{})
	s.opens[local] = settled
	s.work.Go(func() {
		defer close(settled)
		if previous != nil {
			<-previous // a cancelled claim frees the phone only when it ends
		}
		link, err := openDevice(ctx, s.b.transport, local, s.timing.open)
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
			s.b.shared.setError(e.stream.localID, linkErrorText(e.text))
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
		s.control(streamClose(id, why))
	}
}

func (s *session) onOpened(e opened) {
	if e.err != nil {
		s.b.log.Warn("device bridge: cannot open", "device", e.stream.localID, "stream", e.id, "error", e.err)
		s.b.shared.setError(e.stream.localID, openErrorText(e.err))
		s.drop(e.id, e.stream, openCloseReason(e.err))
		return
	}
	if s.streams[e.id] != e.stream {
		e.link.Close()
		return
	}
	e.stream.link = e.link
	s.b.shared.setHeld(e.stream.localID, false)
	s.control(streamReady(e.id))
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
		if held, known := b.transport.HeldByOther(d.LocalID); known {
			b.shared.setHeld(d.LocalID, held)
		}
	}
}

// showLocal lists the phones while there is no connection.
func (b *Bridge) showLocal() error {
	devices, err := b.transport.List()
	if err != nil {
		return err
	}
	b.shared.change(func(st *Status) {
		list := plainStatus(devices)
		for i := range list {
			list[i].Streaming = slices.ContainsFunc(st.Devices, func(o DeviceStatus) bool {
				return o.LocalID == list[i].LocalID && o.Streaming
			})
		}
		st.Devices = list
	})
	b.checkHeld(devices)
	return nil
}

// sleep returns early when the kill switch changes or ctx ends.
func sleep(ctx context.Context, d time.Duration, changed <-chan struct{}) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
	case <-changed:
	case <-ctx.Done():
	}
}

// supervise keeps the tunnel up while the bridge is on.
func (b *Bridge) supervise(ctx context.Context) {
	backoff, failedConnects := b.minBackoff, 0
	for ctx.Err() == nil {
		on, changed := b.shared.enabled()
		if on.Err() != nil {
			backoff = b.minBackoff
			sleep(ctx, time.Hour, changed)
			continue
		}
		notReady := func(state ConnectionState, text *string) {
			b.shared.change(func(st *Status) { st.Connection, st.Error = state, text })
			sleep(ctx, notReadyRecheck, changed)
		}
		if err := b.showLocal(); errors.Is(err, ErrUnsupported) {
			text := err.Error()
			notReady(Offline, &text)
			continue
		}
		if b.ready != nil {
			if state := b.ready(ctx); state == NoSession || state == NoNexus {
				b.shared.change(func(st *Status) { st.Connection = state })
				sleep(ctx, notReadyRecheck, changed)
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
		sleep(ctx, backoff, changed)
		backoff = min(backoff*2, maxBackoff)
		// Nexus may have moved: ask again before the next try.
		if failedConnects >= refreshAfter && on.Err() == nil && ctx.Err() == nil && b.refresh != nil {
			b.refresh(ctx)
		}
	}
}
