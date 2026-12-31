// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func port(id string) LocalDevice {
	return LocalDevice{LocalID: SerialLocalID(id), Kind: SerialKind, Serial: id, Label: "CP2102"}
}

func tab(id string) LocalDevice {
	return LocalDevice{LocalID: BrowserLocalID(id), Kind: BrowserKind, Serial: id, Label: "Isolated browser"}
}

func offered(devices ...LocalDevice) (out []registerDevice) {
	for _, d := range devices {
		out = append(out, registerDevice{LocalDevice: d})
	}
	return out
}

// kinds is a bridge with a transport for each kind, as the app has it.
type kinds struct {
	*fixture
	phones, ports, tabs *fakeTransport
}

func setUpKinds(t *testing.T, dir string, change func(*Options), phones, ports, tabs []LocalDevice) *kinds {
	k := &kinds{phones: newFake(phones...), ports: newFake(ports...), tabs: newFake(tabs...)}
	k.fixture = setUp(t, k.phones, func(b *Bridge) {
		o := Options{Nexus: b.nexus, ConfigDir: dir, Transport: k.phones, Serial: k.ports, Browsers: k.tabs, Log: b.log}
		if change != nil {
			change(&o)
		}
		made := New(o)
		b.shared, b.transport, b.browsers, b.dir, b.listen = made.shared, made.transport, made.browsers, made.dir, made.listen
		*made = Bridge{shared: made.shared} // its closures only need this
	})
	return k
}

func (k *kinds) do(command, args string) Status {
	k.t.Helper()
	got, err := k.bridge.Invoke(k.t.Context(), command, json.RawMessage(args))
	if err != nil {
		k.t.Fatalf("%s %s: %v", command, args, err)
	}
	return got.(Status)
}

func (k *kinds) device(localID string) DeviceStatus {
	for _, d := range k.bridge.Status().Devices {
		if d.LocalID == localID {
			return d
		}
	}
	return DeviceStatus{}
}

// use registers a device and opens a stream to it.
func (k *kinds) use(fake *fakeTransport, d LocalDevice, id string, streamID int) *phone {
	k.t.Helper()
	lease := `"lease_id":"l_` + id + `"`
	k.send(`{"type":"lease_updated","device_id":"` + id + `","lease_generation":1,"lease":{` + lease + `,"device_id":"` + id + `","lessee":"scope-dev"}}`)
	eventually(k.t, "the lease of "+id, func() bool { return k.device(d.LocalID).Lease != nil })
	n := string(rune('0' + streamID))
	k.send(`{"type":"stream_open","stream_id":` + n + `,"device_id":"` + id + `","kind":"` + d.Kind + `",` + lease + `,"lease_generation":1,"recipient":"scope-dev"}`)
	k.want(`{"type":"stream_ready","stream_id":` + n + `}`)
	return receive(k.t, fake.phones, "open")
}

const registeredAll = `{"type":"registered","devices":[{"id":"rdev_p","kind":"adb","serial":"A"},` +
	`{"id":"rdev_s","kind":"serial","serial":"S"},{"id":"rdev_b","kind":"browser","serial":"B"}]}`

func open(t *testing.T, p *phone, what string) {
	t.Helper()
	select {
	case <-p.closed:
		t.Fatalf("%s was cut too", what)
	default:
	}
}

func TestKindsAreIndependent(t *testing.T) {
	for _, c := range []struct {
		kind        string
		left, again []LocalDevice
		off, on     string
	}{
		{adbKind, []LocalDevice{tab("B"), port("S")}, []LocalDevice{tab("B"), port("S"), pixel("A")}, "usb:A", "serial:S"},
		{SerialKind, []LocalDevice{tab("B"), pixel("A")}, []LocalDevice{tab("B"), port("S"), pixel("A")}, "serial:S", "usb:A"},
	} {
		t.Run(c.kind, func(t *testing.T) {
			k := setUpKinds(t, t.TempDir(), nil, []LocalDevice{pixel("A")}, []LocalDevice{port("S")}, []LocalDevice{tab("B")})
			k.connect(offered(tab("B"), port("S"), pixel("A"))...)
			k.send(registeredAll)
			streams := map[string]*phone{
				"usb:A":     k.use(k.phones, pixel("A"), "rdev_p", 1),
				"serial:S":  k.use(k.ports, port("S"), "rdev_s", 2),
				"browser:B": k.use(k.tabs, tab("B"), "rdev_b", 3),
			}
			s := k.do("set_device_kind_enabled", `{"kind":"`+c.kind+`","enabled":false}`)
			if s.PhonesEnabled != (c.kind != adbKind) || s.SerialEnabled != (c.kind != SerialKind) || !s.Enabled || s.Connection != Connected {
				t.Fatalf("%+v", s)
			}
			if d := k.device(c.off); d.Lease != nil || d.DeviceID != nil || d.Streaming {
				t.Fatalf("still shared: %+v", d)
			}
			receive(t, streams[c.off].closed, "cut")
			k.wantRegister(offered(c.left...)...)
			if _, got := k.next(); !strings.Contains(string(got), `"stream_close"`) || !strings.Contains(string(got), `"eof"`) {
				t.Fatalf("got %s", got)
			}
			open(t, streams[c.on], c.on)
			open(t, streams["browser:B"], "the browser")

			k.do("set_device_kind_enabled", `{"kind":"`+c.kind+`","enabled":true}`)
			k.wantRegister(offered(c.again...)...)
		})
	}
}

func TestBrowsersGoOnWithoutPhonesAndSerialPorts(t *testing.T) {
	dir := t.TempDir()
	k := setUpKinds(t, dir, nil, []LocalDevice{pixel("A")}, []LocalDevice{port("S")}, []LocalDevice{tab("B")})
	k.connect(offered(tab("B"), port("S"), pixel("A"))...)
	k.send(registeredAll)
	p := k.use(k.tabs, tab("B"), "rdev_b", 1)
	if s := k.do("set_device_bridge_enabled", `{"enabled":false}`); s.Enabled || s.PhonesEnabled || s.SerialEnabled || s.Connection != Connected {
		t.Fatalf("%+v", s)
	}
	k.wantRegister(offered(tab("B"))...)
	open(t, p, "the browser")
	// Nothing is left to share, so the tunnel closes, until there is a browser again.
	k.tabs.set(func() { k.tabs.devices = nil })
	eventually(t, "no tunnel", func() bool { return k.bridge.Status().Connection == Disabled })
	receive(t, p.closed, "cut")
	k.tabs.set(func() { k.tabs.devices = []LocalDevice{tab("C")} })
	k.connect(offered(tab("C"))...)
	k.stop()

	// The same after a restart.
	k = setUpKinds(t, dir, nil, []LocalDevice{pixel("A")}, []LocalDevice{port("S")}, []LocalDevice{tab("B")})
	k.connect(offered(tab("B"))...)
}

// The only switch of an older version was for browsers too.
func TestBrowsersStayOffAfterAnUpdate(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, prefsFile), []byte(`{"enabled":false}`), 0o600); err != nil {
		t.Fatal(err)
	}
	k := setUpKinds(t, dir, nil, []LocalDevice{pixel("A")}, []LocalDevice{port("S")}, []LocalDevice{tab("B")})
	// Off, but listed, so that it can be turned on.
	eventually(t, "the browser's row", func() bool { return k.device("browser:B").Label != "" })
	if s := k.bridge.Status(); s.Connection != Disabled || s.Enabled || k.device("browser:B").Enabled || k.bridge.Shares() {
		t.Fatalf("%+v", s)
	}
	// One made later is on, and the earlier one still isn't.
	k.tabs.set(func() { k.tabs.devices = []LocalDevice{tab("B"), tab("C")} })
	k.connect(offered(tab("C"))...)
	k.stop()

	k = setUpKinds(t, dir, nil, []LocalDevice{pixel("A")}, []LocalDevice{port("S")}, []LocalDevice{tab("B"), tab("C")})
	k.connect(offered(tab("C"))...)
	k.do("set_device_sharing_enabled", `{"localId":"browser:B","enabled":true}`)
	k.wantRegister(offered(tab("B"), tab("C"))...)
}

func TestOneBrowserOff(t *testing.T) {
	dir := t.TempDir()
	k := setUpKinds(t, dir, nil, []LocalDevice{pixel("A")}, nil, []LocalDevice{tab("B"), tab("C")})
	k.nexus.lease = func(method, path, _ string) (int, string) {
		t.Errorf("asked the fort: %s %s", method, path)
		return 500, ""
	}
	k.connect(offered(tab("B"), tab("C"), pixel("A"))...)
	k.send(`{"type":"registered","devices":[{"id":"rdev_b","kind":"browser","serial":"B"},{"id":"rdev_c","kind":"browser","serial":"C"},{"id":"rdev_p","kind":"adb","serial":"A"}]}`)
	b, c := k.use(k.tabs, tab("B"), "rdev_b", 1), k.use(k.tabs, tab("C"), "rdev_c", 2)
	k.do("set_device_sharing_enabled", `{"localId":"browser:B","enabled":false}`)
	receive(t, b.closed, "cut")
	k.wantRegister(offered(tab("C"), pixel("A"))...)
	k.want(`{"type":"stream_close","stream_id":1,"reason":"eof"}`)
	open(t, c, "the other browser")
	if d := k.device("browser:B"); d.Enabled || d.Lease != nil || d.DeviceID != nil {
		t.Fatalf("%+v", d)
	}
	// Without phones and serial ports, the last browser's switch closes the tunnel.
	k.do("set_device_bridge_enabled", `{"enabled":false}`)
	k.wantRegister(offered(tab("C"))...)
	if s := k.do("set_device_sharing_enabled", `{"localId":"browser:C","enabled":false}`); s.Connection != Disabled || k.bridge.Shares() {
		t.Fatalf("%+v", s)
	}
	receive(t, c.closed, "cut")
	k.do("set_device_sharing_enabled", `{"localId":"browser:B","enabled":true}`)
	k.connect(offered(tab("B"))...)
}

func TestStopSharingTurnsOffWhatIsThere(t *testing.T) {
	dir := t.TempDir()
	session := tab("tab")
	session.SessionOnly = true
	k := setUpKinds(t, dir, nil, []LocalDevice{pixel("A")}, nil, []LocalDevice{tab("B"), session})
	k.connect(offered(tab("B"), session, pixel("A"))...)
	if err := k.bridge.StopSharing(); err != nil {
		t.Fatal(err)
	}
	if s := k.bridge.Status(); s.Connection != Disabled || s.Enabled || k.device("browser:B").Enabled || k.device("browser:tab").Enabled || k.bridge.Shares() {
		t.Fatalf("%+v", s)
	}
	if w, _ := readSwitches(dir); w.phones || w.serial || !reflect.DeepEqual(w.off, map[string]bool{"browser:B": true}) {
		t.Errorf("saved %+v", w)
	}
}

func TestOneDeviceOff(t *testing.T) {
	dir := t.TempDir()
	calls := func(method, path, _ string) (int, string) {
		t.Errorf("asked the fort: %s %s", method, path)
		return 500, ""
	}
	k := setUpKinds(t, dir, nil, []LocalDevice{pixel("A"), pixel("B")}, []LocalDevice{port("S")}, nil)
	k.nexus.lease = calls // who may use it, and everything else in the fort, is left alone
	k.connect(offered(port("S"), pixel("A"), pixel("B"))...)
	k.send(`{"type":"registered","devices":[{"id":"rdev_p","kind":"adb","serial":"A"},{"id":"rdev_q","kind":"adb","serial":"B"},{"id":"rdev_s","kind":"serial","serial":"S"}]}`)
	a, b := k.use(k.phones, pixel("A"), "rdev_p", 1), k.use(k.phones, pixel("B"), "rdev_q", 2)
	k.do("set_device_sharing_enabled", `{"localId":"usb:A","enabled":false}`)
	if d := k.device("usb:A"); d.Enabled || d.Lease != nil || d.DeviceID != nil || d.Streaming || d.Label == "" {
		t.Fatalf("%+v", d)
	}
	receive(t, a.closed, "cut")
	k.wantRegister(offered(port("S"), pixel("B"))...)
	k.want(`{"type":"stream_close","stream_id":1,"reason":"eof"}`)
	open(t, b, "the other phone")
	if d := k.device("usb:B"); !d.Enabled || d.Lease == nil || !d.Streaming {
		t.Fatalf("%+v", d)
	}
	k.send(`{"type":"stream_open","stream_id":3,"device_id":"rdev_p","kind":"adb","lease_id":"l_rdev_p","lease_generation":1,"recipient":"scope-dev"}`)
	k.want(`{"type":"stream_close","stream_id":3,"reason":"stale_binding"}`)

	// The switch of all phones leaves that of each phone as it was.
	k.do("set_device_kind_enabled", `{"kind":"adb","enabled":false}`)
	k.wantRegister(offered(port("S"))...)
	k.want(`{"type":"stream_close","stream_id":2,"reason":"eof"}`)
	k.do("set_device_kind_enabled", `{"kind":"adb","enabled":true}`)
	k.wantRegister(offered(port("S"), pixel("B"))...)
	k.stop()

	k = setUpKinds(t, dir, nil, []LocalDevice{pixel("A"), pixel("B")}, []LocalDevice{port("S")}, nil)
	k.connect(offered(port("S"), pixel("B"))...)
	k.do("set_device_sharing_enabled", `{"localId":"usb:A","enabled":true}`)
	k.wantRegister(offered(port("S"), pixel("A"), pixel("B"))...)

	for _, args := range []string{`{"localId":"usb:A"}`, `{"localId":"usb:gone","enabled":false}`, `{"localId":"browser:gone","enabled":false}`} {
		if _, err := k.bridge.Invoke(t.Context(), "set_device_sharing_enabled", json.RawMessage(args)); err == nil {
			t.Errorf("took %s", args)
		}
	}
	if _, err := k.bridge.Invoke(t.Context(), "set_device_kind_enabled", json.RawMessage(`{"kind":"browser","enabled":false}`)); err == nil {
		t.Error("turned browsers off")
	}
}

// Off and on again at once still ends the use of the device.
func TestOffAndOnAgainEndsTheLease(t *testing.T) {
	k := setUpKinds(t, t.TempDir(), func(*Options) {}, []LocalDevice{pixel("A")}, []LocalDevice{port("S")}, nil)
	k.connect(offered(port("S"), pixel("A"))...)
	k.send(`{"type":"registered","devices":[{"id":"rdev_p","kind":"adb","serial":"A"},{"id":"rdev_s","kind":"serial","serial":"S"}]}`)
	p := k.use(k.phones, pixel("A"), "rdev_p", 1)
	k.do("set_device_sharing_enabled", `{"localId":"usb:A","enabled":false}`)
	k.do("set_device_sharing_enabled", `{"localId":"usb:A","enabled":true}`)
	receive(t, p.closed, "cut")
	k.wantRegister(offered(port("S"))...)
	k.want(`{"type":"stream_close","stream_id":1,"reason":"eof"}`)
	k.wantRegister(offered(port("S"), pixel("A"))...)
	if d := k.device("usb:A"); !d.Enabled || d.Lease != nil {
		t.Fatalf("%+v", d)
	}
}

// A phone that takes nothing keeps the session busy, but not its switch.
func TestOneDeviceOffCutsASlowPhone(t *testing.T) {
	phones := newFake(pixel("A"))
	phones.queue = 0
	f := start(t, phones)
	p := f.openStream()
	for range 3 {
		if err := f.ws.WriteMessage(websocket.BinaryMessage, []byte{0, 0, 0, 1, 'x'}); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(20 * time.Millisecond)
	if _, err := f.bridge.SetDeviceEnabled("usb:A", false); err != nil {
		t.Fatal(err)
	}
	receive(t, p.closed, "cut")
	f.wantRegister()
}

func TestOffEndsTheLoanToLocalContainers(t *testing.T) {
	k := setUpKinds(t, t.TempDir(), func(o *Options) { o.Listen = "127.0.0.1:0" }, []LocalDevice{pixel("A")}, nil, nil)
	lend := func() error {
		_, err := k.bridge.Invoke(t.Context(), "lend_device_locally", json.RawMessage(`{"localId":"usb:A","untilRevoked":true}`))
		return err
	}
	eventually(t, "listening", func() bool { return k.bridge.Status().LocalListen != nil && k.device("usb:A").Label != "" })
	if err := lend(); err != nil {
		t.Fatal(err)
	}
	loan := k.bridge.shared.loanOf("usb:A")
	k.do("set_device_sharing_enabled", `{"localId":"usb:A","enabled":false}`)
	if loan.ctx.Err() == nil || k.device("usb:A").Lease != nil || lend() == nil {
		t.Error("still lent, or lent again while it is off")
	}
	// Serial ports alone need no listener for phones.
	k.do("set_device_kind_enabled", `{"kind":"adb","enabled":false}`)
	eventually(t, "not listening", func() bool { return k.bridge.Status().LocalListen == nil })
}

func TestMoveCutsFirst(t *testing.T) {
	k := setUpKinds(t, t.TempDir(), nil, nil, nil, []LocalDevice{tab("B")})
	k.connect(offered(tab("B"))...)
	no := errors.New("no")
	if err := k.bridge.Move(func() error {
		if k.bridge.Status().Connection != Disabled {
			t.Error("still connected to the earlier fort")
		}
		return no
	}); err != no {
		t.Fatal(err)
	}
	k.connect(offered(tab("B"))...)
}

func TestSwitchesFile(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "new")
	path := filepath.Join(dir, prefsFile)
	is := func(what string, phones, serial bool, off ...string) {
		t.Helper()
		want := switches{phones, serial, map[string]bool{}}
		for _, id := range off {
			want.off[id] = true
		}
		if got, _ := readSwitches(dir); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: got %+v, want %+v", what, got, want)
		}
	}
	is("no file", true, true)
	// A port without an ID of its own is only off for this session.
	if err := writeSwitches(dir, switches{false, true, map[string]bool{"usb:B": true, "usb:A": true, "serial:session:1": false}}); err != nil {
		t.Fatal(err)
	}
	is("written", false, true, "usb:A", "usb:B")
	want := "{\n  \"enabled\": false,\n  \"phones_enabled\": false,\n  \"serial_enabled\": true,\n  \"disabled_devices\": [\n    \"usb:A\",\n    \"usb:B\"\n  ]\n}"
	if got, _ := os.ReadFile(path); string(got) != want {
		t.Errorf("got %s", got)
	}
	if err := writeSwitches(dir, switches{true, true, map[string]bool{"usb:A": true}}); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(path); !strings.Contains(string(got), `"enabled": false`) {
		t.Errorf("an older version would share a device that is off: %s", got)
	}
	for text, on := range map[string][2]bool{
		`{}`: {true, true}, `nonsense`: {true, true}, `{"enabled":true}`: {true, true},
		"{\n  \"enabled\": false\n}":              {false, false},
		`{"enabled":false,"serial_enabled":true}`: {false, true},
		`{"enabled":true,"phones_enabled":false}`: {false, true},
	} {
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		is(text, on[0], on[1])
	}
}

func TestASessionOnlyPortIsOffForThisSession(t *testing.T) {
	dir := t.TempDir()
	p := port("session:1")
	p.SessionOnly = true
	k := setUpKinds(t, dir, nil, nil, []LocalDevice{p}, nil)
	k.connect(offered(p)...)
	k.do("set_device_sharing_enabled", `{"localId":"serial:session:1","enabled":false}`)
	k.wantRegister()
	if w, _ := readSwitches(dir); k.device(p.LocalID).Enabled || len(w.off) != 0 {
		t.Error("on, or saved")
	}
}
