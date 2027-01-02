// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// mockNexus is Nexus and the host's port to it: each tunnel comes out of tunnels,
// each lease call goes to lease.
type mockNexus struct {
	teams   atomic.Pointer[string] // Hive's directory; nil: no answer
	server  *httptest.Server
	tunnels chan *websocket.Conn
	lease   func(method, path, body string) (int, string)
	// down makes Dial fail.
	down atomic.Bool
}

func newNexus(t *testing.T) *mockNexus {
	n := &mockNexus{tunnels: make(chan *websocket.Conn, 8)}
	mux := http.NewServeMux()
	mux.HandleFunc(connectPath, func(w http.ResponseWriter, r *http.Request) {
		ws, err := new(websocket.Upgrader).Upgrade(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		n.tunnels <- ws
	})
	n.server = httptest.NewServer(mux)
	t.Cleanup(n.server.Close)
	return n
}

func (n *mockNexus) Dial(ctx context.Context, service, path string) (*websocket.Conn, error) {
	if n.down.Load() {
		return nil, errors.New("connection refused")
	}
	if service != "nexus" {
		return nil, errors.New("wrong service")
	}
	ws, _, err := websocket.DefaultDialer.DialContext(ctx, "ws"+strings.TrimPrefix(n.server.URL, "http")+path, nil)
	return ws, err
}

func (n *mockNexus) Call(_ context.Context, service, method, path string, body []byte) (int, []byte, error) {
	if teams := n.teams.Load(); service == "hive" && method == "GET" && path == "/v1/directory/teams" && teams != nil {
		return 200, []byte(*teams), nil
	}
	if n.down.Load() || service != "nexus" {
		return 0, nil, errors.New("connection refused")
	}
	status, answer := n.lease(method, path, string(body))
	return status, []byte(answer), nil
}

type fixture struct {
	t      *testing.T
	bridge *Bridge
	fake   *fakeTransport
	nexus  *mockNexus
	ws     *websocket.Conn
	stop   func()
	seen   func() []Status
}

// optIn saves that the user turned on every kind and these devices.
func optIn(t *testing.T, dir string, devices ...LocalDevice) {
	t.Helper()
	w := switches{phones: true, serial: true, browsers: true, enabled: map[string]bool{}}
	for _, d := range devices {
		w.enabled[d.LocalID] = true
	}
	if err := writeSwitches(dir, w); err != nil {
		t.Fatal(err)
	}
}

// setUp runs a bridge with fast timing, for which the user turned on what is there; change
// may change it before it runs.
func setUp(t *testing.T, fake *fakeTransport, change func(*Bridge)) *fixture {
	f := &fixture{t: t, fake: fake, nexus: newNexus(t)}
	var mu sync.Mutex
	var seen []Status
	f.seen = func() []Status { mu.Lock(); defer mu.Unlock(); return append([]Status(nil), seen...) }
	dir := t.TempDir()
	optIn(t, dir, fake.devices...)
	f.bridge = New(Options{
		Nexus: f.nexus, ConfigDir: dir, Transport: fake, Log: slog.New(slog.DiscardHandler),
		Emit: func(event string, detail any) {
			if event != StatusEvent {
				t.Errorf("event %s", event)
			}
			mu.Lock()
			seen = append(seen, detail.(Status))
			mu.Unlock()
		},
	})
	f.bridge.timing = timing{ping: 100 * time.Millisecond, readDeadline: 5 * time.Second, poll: 10 * time.Millisecond, open: patience}
	f.bridge.minBackoff = 10 * time.Millisecond
	if change != nil {
		change(f.bridge)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); f.bridge.Run(ctx) }()
	f.stop = func() {
		cancel()
		select {
		case <-done:
		case <-time.After(patience):
			t.Error("the bridge did not stop")
		}
	}
	t.Cleanup(func() { f.stop() })
	return f
}

// connect accepts the next tunnel and checks the list that comes with it.
func (f *fixture) connect(devices ...registerDevice) {
	f.t.Helper()
	f.ws = receive(f.t, f.nexus.tunnels, "tunnel")
	f.t.Cleanup(func() { f.ws.Close() })
	f.wantRegister(devices...)
}

func start(t *testing.T, fake *fakeTransport) *fixture {
	f := setUp(t, fake, nil)
	f.connect(registerDevice{LocalDevice: pixel("A")})
	f.send(`{"type":"registered","devices":[{"id":"rdev_a","local_id":"usb:A","kind":"adb","serial":"A"}]}`)
	return f
}

func (f *fixture) send(frame string) {
	f.t.Helper()
	if err := f.ws.WriteMessage(websocket.TextMessage, []byte(frame)); err != nil {
		f.t.Fatal(err)
	}
}

func (f *fixture) next() (int, []byte) {
	f.t.Helper()
	_ = f.ws.SetReadDeadline(time.Now().Add(patience))
	kind, data, err := f.ws.ReadMessage()
	if err != nil {
		f.t.Fatal(err)
	}
	return kind, data
}

func (f *fixture) want(frame string) {
	f.t.Helper()
	if kind, got := f.next(); kind != websocket.TextMessage || string(got) != frame {
		f.t.Fatalf("got %q, want %s", got, frame)
	}
}

func (f *fixture) wantRegister(devices ...registerDevice) {
	f.t.Helper()
	want := make([]wire.Device, 0, len(devices))
	for _, d := range devices {
		want = append(want, wire.Device{LocalID: d.LocalID, Kind: d.Kind, Serial: d.Serial, Label: d.Label, Busy: d.Busy, SessionOnly: d.SessionOnly})
	}
	frame, err := wire.RegisterDevices(want)
	if err != nil {
		f.t.Fatal(err)
	}
	f.want(string(frame))
}

// turnOn waits until the device is listed, and turns it on.
func (f *fixture) turnOn(localID string) {
	f.t.Helper()
	eventually(f.t, localID, func() bool {
		_, err := f.bridge.SetDeviceEnabled(localID, true)
		return err == nil
	})
}

func (f *fixture) row() DeviceStatus {
	if s := f.bridge.Status(); len(s.Devices) > 0 {
		return s.Devices[0]
	}
	return DeviceStatus{}
}

func (f *fixture) openStream() *phone {
	f.t.Helper()
	f.lease()
	f.send(`{"type":"stream_open","stream_id":1,"device_id":"rdev_a"}`)
	f.want(`{"type":"stream_ready","stream_id":1}`)
	return receive(f.t, f.fake.phones, "open")
}

const leaseUpdated = `{"type":"lease_updated","device_id":"rdev_a","lease":{"lease_id":"l1","device_id":"rdev_a","lessee":"scope-dev","vm_id":"vm_1","expires_at":"2026-12-24T14:30:00Z","lent_by":"owner"}}`

func (f *fixture) lease() {
	f.send(leaseUpdated)
	eventually(f.t, "the lease", func() bool { return f.row().Lease != nil })
}

func TestFrames(t *testing.T) {
	frame := func(b []byte, err error) string {
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	a := wire.Device{LocalID: "usb:A", Kind: adbKind, Serial: "A", Label: "Pixel 5"}
	busy := a
	busy.Busy = true
	for want, got := range map[string]string{
		`{"type":"register","devices":[{"kind":"adb","serial":"A","label":"Pixel 5","local_id":"usb:A"}]}`:             frame(wire.RegisterDevices([]wire.Device{a})),
		`{"type":"register","devices":[{"kind":"adb","serial":"A","label":"Pixel 5","local_id":"usb:A","busy":true}]}`: frame(wire.RegisterDevices([]wire.Device{busy})),
		`{"type":"stream_ready","stream_id":1}`:                      frame(wire.StreamReady(1)),
		`{"type":"stream_close","stream_id":1,"reason":"unplugged"}`: frame(wire.StreamClose(1, string(Unplugged))),
	} {
		if got != want {
			t.Errorf("got %s, want %s", got, want)
		}
	}
	frames := dataFrames(0x01020304, bytes.Repeat([]byte{9}, maxFramePayload+10))
	if len(frames) != 2 || len(frames[0]) != 4+maxFramePayload || !bytes.Equal(frames[1], append([]byte{1, 2, 3, 4}, bytes.Repeat([]byte{9}, 10)...)) {
		t.Error("wrong chunks")
	}
	if _, _, ok := splitDataFrame([]byte{0, 1}); ok {
		t.Error("took a short frame")
	}
}

func TestLeaseAndStreamLifecycle(t *testing.T) {
	f := start(t, newFake(pixel("A")))
	f.lease()
	d := f.row()
	if f.bridge.Status().Connection != Connected || *d.DeviceID != "rdev_a" || *d.Lease.LentBy != "owner" || *d.Lease.VMID != "vm_1" {
		t.Fatalf("%+v", d)
	}
	f.send(`{"type":"something_new"}`)
	f.send(`not JSON`)

	p := f.openStream()
	eventually(t, "streaming", func() bool { return f.row().Streaming })
	if err := f.ws.WriteMessage(websocket.BinaryMessage, append([]byte{0, 0, 0, 1}, "CNXN"...)); err != nil {
		t.Fatal(err)
	}
	if got := receive(t, p.fromHost, "bytes"); string(got) != "CNXN" {
		t.Fatalf("%q", got)
	}
	p.toHost <- LinkEvent{Data: []byte("reply")}
	if kind, got := f.next(); kind != websocket.BinaryMessage || string(got) != "\x00\x00\x00\x01reply" {
		t.Fatalf("%q", got)
	}
	f.send(`{"type":"stream_open","stream_id":8,"device_id":"rdev_a"}`)
	f.want(`{"type":"stream_close","stream_id":8,"reason":"error"}`)
	f.send(`{"type":"stream_close","stream_id":1,"reason":"eof"}`)
	receive(t, p.closed, "close")
	eventually(t, "no stream", func() bool { return !f.row().Streaming })

	// The same ID again, then the phone ends it.
	p = f.openStream()
	p.toHost <- LinkEvent{Closed: EOF}
	f.want(`{"type":"stream_close","stream_id":1,"reason":"eof"}`)
	receive(t, p.closed, "close")

	f.send(`{"type":"lease_updated","device_id":"rdev_a"}`)
	eventually(t, "no lease", func() bool { return f.row().Lease == nil })

	// Nexus goes away: registrations end, and the bridge connects again.
	f.ws.Close()
	f.connect(registerDevice{LocalDevice: pixel("A")})
	eventually(t, "a fresh start", func() bool { return f.row().DeviceID == nil })
}

func TestUnplugClosesTheStreamAndRegistersAgain(t *testing.T) {
	fake := newFake(pixel("A"), pixel("B"))
	f := setUp(t, fake, nil)
	f.connect(registerDevice{LocalDevice: pixel("A")}, registerDevice{LocalDevice: pixel("B")})
	f.send(`{"type":"registered","devices":[{"id":"rdev_a","local_id":"usb:A","kind":"adb","serial":"A"},{"id":"rdev_b","kind":"adb","serial":"B"}]}`)
	p := f.openStream()
	fake.set(func() { fake.devices = fake.devices[1:] })
	f.wantRegister(registerDevice{LocalDevice: pixel("B")})
	f.want(`{"type":"stream_close","stream_id":1,"reason":"unplugged"}`)
	receive(t, p.closed, "close")
	if d := f.row(); d.DeviceID == nil || *d.DeviceID != "rdev_b" {
		t.Fatalf("%+v", d)
	}
	f.send(`{"type":"stream_open","stream_id":2,"device_id":"rdev_a"}`)
	f.want(`{"type":"stream_close","stream_id":2,"reason":"stale_binding"}`)
}

func TestErrorsStayOnThePhoneUntilItAnswers(t *testing.T) {
	fake := newFake(pixel("A"))
	fake.openError = fs.ErrPermission
	f := start(t, fake)
	f.lease()
	f.send(`{"type":"stream_open","stream_id":1,"device_id":"rdev_a"}`)
	f.want(`{"type":"stream_close","stream_id":1,"reason":"error"}`)
	want := func(text string) {
		t.Helper()
		if got := f.row().LastError; got == nil || *got != text {
			t.Fatalf("got %v", got)
		}
	}
	want(openErrorText("usb:A", fs.ErrPermission))
	fake.set(func() { fake.openError = nil })

	p := f.openStream()
	p.toHost <- LinkEvent{Closed: Failed, Error: "endpoint stalled"}
	f.want(`{"type":"stream_close","stream_id":1,"reason":"error"}`)
	want("Lost the connection to the phone: endpoint stalled")

	p = f.openStream()
	want("Lost the connection to the phone: endpoint stalled")
	p.toHost <- LinkEvent{Data: []byte("CNXN")}
	f.next()
	if got := f.row().LastError; got != nil {
		t.Fatalf("still %q", *got)
	}
}

func TestClosingAStreamCancelsItsOpen(t *testing.T) {
	fake := newFake(pixel("A"))
	fake.stall = true
	f := start(t, fake)
	f.lease()
	for range 20 { // the next open races with the cancelled one
		f.send(`{"type":"stream_open","stream_id":1,"device_id":"rdev_a"}`)
		receive(t, fake.stalled, "open")
		f.send(`{"type":"stream_close","stream_id":1,"reason":"error"}`)
	}
	fake.set(func() { fake.stall = false })
	f.openStream()
}

func TestAStalledOpenTimesOut(t *testing.T) {
	fake := newFake(pixel("A"))
	fake.stall = true
	f := setUp(t, fake, func(b *Bridge) { b.timing.open = 50 * time.Millisecond })
	f.connect(registerDevice{LocalDevice: pixel("A")})
	f.send(`{"type":"registered","devices":[{"id":"rdev_a","local_id":"usb:A","kind":"adb","serial":"A"}]}`)
	f.lease()
	f.send(`{"type":"stream_open","stream_id":1,"device_id":"rdev_a"}`)
	f.want(`{"type":"stream_close","stream_id":1,"reason":"error"}`)
	if got := f.row().LastError; got == nil || *got != "Can't open the phone: opening the USB device timed out" {
		t.Fatalf("got %v", got)
	}
	fake.set(func() { fake.stall = false })
	f.openStream()
}

func TestAPhoneHeldByAnotherProgram(t *testing.T) {
	for _, c := range []struct {
		canTell bool
		by      Holder
		text    string
	}{
		{true, Holder{}, busyText},
		{true, Holder{"adb", 2034697}, adbBusyText},
		{false, Holder{}, busyText},
		{false, Holder{"adb", 2034697}, adbBusyText},
	} {
		canTell := c.canTell
		fake := newFake(pixel("A"))
		fake.held, fake.by, fake.canTell = true, c.by, canTell
		f := setUp(t, fake, nil)
		free, busy := registerDevice{pixel("A"), false}, registerDevice{pixel("A"), true}
		f.connect(registerDevice{pixel("A"), canTell})
		f.send(`{"type":"registered","devices":[{"id":"rdev_a","local_id":"usb:A","kind":"adb","serial":"A"}]}`)
		f.lease()
		f.send(`{"type":"stream_open","stream_id":1,"device_id":"rdev_a"}`)
		f.want(`{"type":"stream_close","stream_id":1,"reason":"busy"}`)
		if d := f.row(); !d.Busy || *d.LastError != c.text {
			t.Fatalf("%+v", d)
		}
		if !canTell {
			f.wantRegister(busy)
		}
		// Where we can tell, we notice that it is free. Our own failed open hides
		// that for the grace, so the test ends it.
		fake.set(func() { fake.held = false })
		if canTell {
			e := f.bridge.transport.(*exclusive)
			e.mu.Lock()
			clear(e.released)
			e.mu.Unlock()
			f.wantRegister(free)
		}
		f.openStream()
		if !canTell {
			f.wantRegister(free)
		}
		if f.row().Busy {
			t.Error("still busy")
		}
		f.stop()
	}
}

// A phone that takes nothing makes Nexus wait, but not the kill switch.
func TestKillSwitchCutsAtOnceAndIsRemembered(t *testing.T) {
	fake := newFake(pixel("A"))
	fake.queue = 0
	f := start(t, fake)
	f.lease()
	p := f.openStream()
	for range 3 {
		if err := f.ws.WriteMessage(websocket.BinaryMessage, []byte{0, 0, 0, 1, 'x'}); err != nil {
			t.Fatal(err)
		}
	}
	got, err := f.bridge.Invoke(t.Context(), "set_device_bridge_enabled", json.RawMessage(`{"enabled":false}`))
	if err != nil {
		t.Fatal(err)
	}
	if s := got.(Status); s.Enabled || s.Connection != Disabled || slices.ContainsFunc(s.Devices, func(d DeviceStatus) bool { return d.Lease != nil || d.Streaming }) {
		t.Fatalf("%+v", s)
	}
	receive(t, p.closed, "close")
	_ = f.ws.SetReadDeadline(time.Now().Add(patience))
	for {
		_, _, err := f.ws.ReadMessage()
		if err != nil {
			var timeout net.Error
			if errors.As(err, &timeout) && timeout.Timeout() {
				t.Fatal("the tunnel stayed open")
			}
			break
		}
	}

	// After a restart it is still off: nothing connects.
	f.stop()
	again := New(Options{Nexus: f.nexus, ConfigDir: f.bridge.dir, Transport: fake, Log: f.bridge.log})
	again.timing, again.minBackoff = f.bridge.timing, f.bridge.minBackoff
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	again.Run(ctx)
	if s := again.Status(); s.Enabled || s.Connection != Disabled || len(f.nexus.tunnels) != 0 {
		t.Fatalf("%+v", s)
	}
}

func TestKillSwitchCutsAlsoWhenItCannotBeSaved(t *testing.T) {
	f := start(t, newFake(pixel("A")))
	p := f.openStream()
	f.bridge.dir += "/device-bridge.json\x00"
	if _, err := f.bridge.SetEnabled(false); err == nil {
		t.Error("no word that it was not saved")
	}
	receive(t, p.closed, "close")
	if f.bridge.Status().Enabled {
		t.Error("still on")
	}
}

func TestTakeBackCutsTheStreamWithoutNexus(t *testing.T) {
	fake := newFake(pixel("A"))
	fake.queue = 0
	f := start(t, fake)
	f.lease()
	p := f.openStream()
	if err := f.ws.WriteMessage(websocket.BinaryMessage, []byte{0, 0, 0, 1, 'x'}); err != nil {
		t.Fatal(err)
	}
	takeBack := func() error {
		_, err := f.bridge.Invoke(t.Context(), "take_back_device", json.RawMessage(`{"deviceId":"rdev_a"}`))
		return err
	}
	// Refused: the loan goes on.
	f.nexus.lease = func(string, string, string) (int, string) { return 500, `{"detail":"no"}` }
	if err := takeBack(); err == nil || err.Error() != "Compute refused: no" {
		t.Fatal(err)
	}
	select {
	case <-p.closed:
		t.Fatal("cut a loan that goes on")
	default:
	}
	f.nexus.lease = func(method, path, body string) (int, string) {
		if method != "DELETE" || path != "/v1/remote-devices/rdev_a/lease" || body != "" {
			t.Errorf("%s %s %s", method, path, body)
		}
		return 204, ""
	}
	if err := takeBack(); err != nil {
		t.Fatal(err)
	}
	receive(t, p.closed, "close")
	f.want(`{"type":"stream_close","stream_id":1,"reason":"eof"}`)
}

func TestAnEndedLeaseCutsItsStream(t *testing.T) {
	f := start(t, newFake(pixel("A")))
	f.lease()
	p := f.openStream()
	f.send(`{"type":"lease_updated","device_id":"rdev_a","lease":null}`)
	receive(t, p.closed, "close")
	f.want(`{"type":"stream_close","stream_id":1,"reason":"eof"}`)
}

func TestASilentNexusIsGivenUp(t *testing.T) {
	f := setUp(t, newFake(pixel("A")), func(b *Bridge) { b.timing.readDeadline = 100 * time.Millisecond })
	// Never read, so that no ping is answered.
	silent := receive(t, f.nexus.tunnels, "tunnel")
	defer silent.Close()
	receive(t, f.nexus.tunnels, "new tunnel")
}

func TestPingsKeepAQuietTunnel(t *testing.T) {
	f := setUp(t, newFake(pixel("A")), func(b *Bridge) { b.timing.readDeadline, b.timing.ping = 300*time.Millisecond, 20*time.Millisecond })
	ws := receive(t, f.nexus.tunnels, "tunnel")
	defer ws.Close()
	pings, pong := 0, ws.PingHandler()
	enough := errors.New("enough")
	ws.SetPingHandler(func(s string) error {
		if pings++; pings == 30 { // twice the deadline
			return enough
		}
		return pong(s)
	})
	for {
		if _, _, err := ws.ReadMessage(); err != nil {
			if !errors.Is(err, enough) {
				t.Fatal(err)
			}
			break
		}
	}
	if len(f.nexus.tunnels) != 0 {
		t.Error("connected again")
	}
}

func TestFailedConnectsFetchTheServicesAgain(t *testing.T) {
	refreshed := make(chan struct{}, 64)
	var f *fixture
	f = setUp(t, newFake(pixel("A")), func(b *Bridge) {
		b.refresh = func(context.Context) { refreshed <- struct{}{} }
		b.nexus.(*mockNexus).down.Store(true)
	})
	receive(t, refreshed, "refresh")
	if s := f.bridge.Status(); s.Error == nil || *s.Error != "connection refused" {
		t.Errorf("%+v", s)
	}
	f.nexus.down.Store(false)
	f.connect(registerDevice{LocalDevice: pixel("A")})
	for _, s := range f.seen() {
		if s.Connection == Offline && s.Error == nil {
			t.Error("offline without a reason")
		}
	}
}

func TestNothingToConnectTo(t *testing.T) {
	for _, state := range []ConnectionState{NoSession, NoNexus} {
		f := setUp(t, newFake(pixel("A")), func(b *Bridge) { b.ready = func(context.Context) ConnectionState { return state } })
		eventually(t, "the state", func() bool { return f.bridge.Status().Connection == state })
		if f.row().Label != "Pixel 5" || len(f.nexus.tunnels) != 0 {
			t.Error("no phone, or a tunnel")
		}
	}
}

func TestLocalBridge(t *testing.T) {
	fake := newFake(pixel("A"))
	fake.openError = errors.New("no luck")
	f := setUp(t, fake, func(b *Bridge) { b.listen = "127.0.0.1:0" })
	eventually(t, "listening", func() bool { s := f.bridge.Status(); return s.LocalListen != nil && len(s.Devices) == 1 })
	addr := *f.bridge.Status().LocalListen
	dial := func() net.Conn {
		t.Helper()
		c, err := net.Dial("tcp", addr)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { c.Close() })
		_ = c.SetDeadline(time.Now().Add(patience))
		return c
	}
	ends := func(c net.Conn) {
		t.Helper()
		var timeout net.Error
		if _, err := c.Read(make([]byte, 1)); err == nil || errors.As(err, &timeout) && timeout.Timeout() {
			t.Fatalf("the connection goes on: %v", err)
		}
	}
	// Attached and shared is not enough: the owner hasn't lent it to containers.
	ends(dial())
	if got := f.row().LastError; got != nil || len(fake.phones) != 0 {
		t.Fatalf("tried a phone that isn't lent: %v", got)
	}
	do := func(command, args string) {
		t.Helper()
		if _, err := f.bridge.Invoke(t.Context(), command, json.RawMessage(args)); err != nil {
			t.Fatal(err)
		}
	}
	do("lend_device_locally", `{"localId":"usb:A","untilRevoked":true}`)
	if l := f.row().Lease; l == nil || !l.Local || !l.UntilRevoked || l.ExpiresAt != nil {
		t.Fatalf("%+v", l)
	}
	ends(dial())
	if got := f.row().LastError; got == nil || *got != "Can't open the phone: no luck" {
		t.Fatalf("got %v", got)
	}
	fake.set(func() { fake.openError = nil })

	c := dial()
	if _, err := c.Write([]byte("CNXN")); err != nil {
		t.Fatal(err)
	}
	p := receive(t, fake.phones, "open")
	if got := receive(t, p.fromHost, "bytes"); string(got) != "CNXN" {
		t.Fatalf("%q", got)
	}
	eventually(t, "streaming", func() bool { return f.row().Streaming })
	// The tunnel publishes its own view of the phone; the local stream stays in it.
	f.ws = receive(t, f.nexus.tunnels, "tunnel")
	t.Cleanup(func() { f.ws.Close() })
	for { // the fort is told that the phone is taken
		if _, got := f.next(); strings.Contains(string(got), `"busy":true`) {
			break
		}
	}
	f.send(`{"type":"registered","devices":[{"id":"rdev_a","local_id":"usb:A","kind":"adb","serial":"A"}]}`)
	var published DeviceStatus
	eventually(t, "registered", func() bool { published = f.row(); return published.DeviceID != nil })
	if !published.Streaming {
		t.Fatal("the tunnel hid the local stream")
	}
	p.toHost <- LinkEvent{Data: []byte("reply")}
	buf := make([]byte, 5)
	if _, err := c.Read(buf); err != nil || string(buf) != "reply" {
		t.Fatalf("%q %v", buf, err)
	}
	ends(dial()) // no second stream
	c.Close()
	receive(t, p.closed, "close")
	p.toHost <- LinkEvent{Closed: EOF}
	eventually(t, "no stream", func() bool { return !f.row().Streaming })

	c = dial()
	p = receive(t, fake.phones, "open")
	p.toHost <- LinkEvent{Closed: Unplugged, Error: "device disconnected"}
	ends(c)
	eventually(t, "the error", func() bool {
		e := f.row().LastError
		return e != nil && *e == "Lost the connection to the phone: device disconnected"
	})

	// Taking the phone back cuts the stream, and nothing opens after it.
	c = dial()
	p = receive(t, fake.phones, "open")
	do("take_back_local_device", `{"localId":"usb:A"}`)
	receive(t, p.closed, "close")
	ends(c)
	close(p.toHost)
	eventually(t, "the end of the stream", func() bool { return !f.row().Streaming })
	ends(dial())
	if f.row().Lease != nil || len(fake.phones) != 0 {
		t.Fatal("still lent")
	}
	// So does the end of its time.
	do("lend_device_locally", `{"localId":"usb:A","seconds":1}`)
	c = dial()
	p = receive(t, fake.phones, "open")
	receive(t, p.closed, "close")
	ends(c)
	close(p.toHost)
	eventually(t, "the end of the loan", func() bool { d := f.row(); return d.Lease == nil && !d.Streaming })

	do("lend_device_locally", `{"localId":"usb:A","untilRevoked":true}`)
	c = dial()
	p = receive(t, fake.phones, "open")
	if _, err := f.bridge.SetEnabled(false); err != nil {
		t.Fatal(err)
	}
	receive(t, p.closed, "close")
	ends(c)
	close(p.toHost)
	eventually(t, "not listening", func() bool { return f.bridge.Status().LocalListen == nil })
	if c, err := net.Dial("tcp", addr); err == nil {
		c.Close()
		t.Error("still listening")
	}
}

// A device that the app itself made is there at once, connected or not.
func TestRescan(t *testing.T) {
	fake := newFake(pixel("A"))
	f := setUp(t, fake, func(b *Bridge) { b.timing.poll = time.Hour })
	f.connect(registerDevice{LocalDevice: pixel("A")})
	fake.set(func() { fake.devices = append(fake.devices, pixel("B")) })
	f.bridge.Rescan()
	f.turnOn("usb:B")
	f.wantRegister(registerDevice{LocalDevice: pixel("A")}, registerDevice{LocalDevice: pixel("B")})

	alone := newFake(pixel("A"))
	g := setUp(t, alone, func(b *Bridge) { b.ready = func(context.Context) ConnectionState { return NoNexus } })
	listed := func(n int) {
		t.Helper()
		for end := time.Now().Add(patience); len(g.bridge.Status().Devices) != n; time.Sleep(5 * time.Millisecond) {
			if time.Now().After(end) {
				t.Fatalf("not %d devices: %+v", n, g.bridge.Status())
			}
		}
	}
	listed(1)
	alone.set(func() { alone.devices = append(alone.devices, pixel("B")) })
	g.bridge.Rescan()
	listed(2)
}

// The websites of a browser are for the user only. The transport makes the details anew
// at each look, which is no change to tell the fort.
func TestTheFortDoesNotLearnABrowsersWebsites(t *testing.T) {
	isolated := browser("bgr_1")
	isolated.SessionOnly = false
	fake := newFake(isolated)
	fake.devices[0].Browser = &BrowserAccess{Origins: []string{"https://shop.example"}, Term: "session"}
	f := setUp(t, fake, nil)
	f.connect(registerDevice{LocalDevice: isolated}) // compares the whole frame
	fake.mu.Lock()
	fake.devices[0].Browser = &BrowserAccess{Origins: []string{"https://shop.example"}, Term: "until_revoked"}
	fake.devices[0].PageTitle, fake.devices[0].PageOrigin = "Cart", "https://shop.example"
	fake.mu.Unlock()
	eventually(t, "the new term", func() bool {
		d := f.bridge.Status().Devices
		return len(d) == 1 && d[0].Browser != nil && d[0].Browser.Term == "until_revoked"
	})
	fake.mu.Lock()
	fake.devices = append(fake.devices, pixel("A"))
	fake.mu.Unlock()
	f.turnOn("usb:A")
	f.wantRegister(registerDevice{LocalDevice: isolated}, registerDevice{LocalDevice: pixel("A")})
}
