// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// phone is the phone's side of an open link; the test plays it.
type phone struct {
	localID  string
	fromHost chan []byte
	toHost   chan LinkEvent
	closed   chan struct{}
	once     sync.Once
}

func (p *phone) Events() <-chan LinkEvent  { return p.toHost }
func (p *phone) Released() <-chan struct{} { return p.closed }
func (p *phone) Close()                    { p.once.Do(func() { close(p.closed) }) }
func (p *phone) Write(ctx context.Context, b []byte) bool {
	select {
	case p.fromHost <- b:
		return true
	case <-p.closed:
	case <-ctx.Done():
	}
	return false
}

type fakeTransport struct {
	mu        sync.Mutex
	devices   []LocalDevice
	listError error
	openError error
	held      bool
	by        Holder
	canTell   bool
	stall     bool
	// queue is the room for bytes to a phone.
	queue   int
	stalled chan struct{}
	phones  chan *phone
}

func newFake(devices ...LocalDevice) *fakeTransport {
	return &fakeTransport{devices: devices, queue: 64, stalled: make(chan struct{}, 64), phones: make(chan *phone, 64)}
}

func (f *fakeTransport) set(change func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change()
}

func (f *fakeTransport) List() ([]LocalDevice, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.devices), f.listError
}

func (f *fakeTransport) Open(ctx context.Context, id string) (Link, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	switch {
	case !slices.ContainsFunc(f.devices, func(d LocalDevice) bool { return d.LocalID == id }):
		return nil, ErrNotAttached
	case f.openError != nil:
		return nil, f.openError
	case f.held:
		err := fmt.Errorf("claim ADB interface: %w", ErrHeld)
		if f.by != (Holder{}) {
			err = &heldError{err, f.by}
		}
		return nil, err
	case f.stall:
		f.mu.Unlock()
		f.stalled <- struct{}{}
		<-ctx.Done()
		f.mu.Lock()
		return nil, ctx.Err()
	}
	p := &phone{localID: id, fromHost: make(chan []byte, f.queue), toHost: make(chan LinkEvent, 64), closed: make(chan struct{})}
	f.phones <- p
	return p, nil
}

func (f *fakeTransport) HeldByOther(string) (by Holder, held, known bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.held || !f.canTell {
		return Holder{}, false, f.canTell
	}
	return f.by, true, true
}

func pixel(serial string) LocalDevice {
	return LocalDevice{LocalID: "usb:" + serial, Kind: adbKind, Serial: serial, Label: "Pixel 5"}
}

const patience = 10 * time.Second

func receive[T any](t *testing.T, c <-chan T, what string) T {
	t.Helper()
	select {
	case v := <-c:
		return v
	case <-time.After(patience):
		t.Fatalf("no %s in time", what)
		panic("unreachable")
	}
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	for end := time.Now().Add(patience); !cond(); time.Sleep(2 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("not reached: %s", what)
		}
	}
}

func ptr[T any](v T) *T { return &v }

func deviceRow(lessee string, registered bool) DeviceStatus {
	d := DeviceStatus{LocalDevice: pixel("A")}
	if registered {
		d.DeviceID = ptr("rdev_1")
	}
	if lessee != "" {
		d.Lease = &Lease{LeaseID: "l1", Lessee: lessee}
	}
	return d
}

const adbBusyText = "adb (PID 2034697) is using this phone. Close it to share the phone."

func TestOpenErrors(t *testing.T) {
	held := fmt.Errorf("claim ADB interface: %w", ErrHeld)
	denied := fmt.Errorf("open: %w", fs.ErrPermission)
	if openErrorText("usb:A", held) != busyText || openCloseReason(held) != Busy {
		t.Error("a phone held by another program does not read as busy")
	}
	named := &heldError{held, Holder{"adb", 2034697}}
	if got := openErrorText("usb:A", fmt.Errorf("open: %w", named)); got != adbBusyText || openCloseReason(named) != Busy {
		t.Errorf("got %q", got)
	}
	if got := named.Error(); got != "claim ADB interface: another program holds the device: adb (PID 2034697)" {
		t.Errorf("the log gets %q", got)
	}
	// Our own other stream: busy for the lessee, but no program to close.
	if openErrorText("usb:A", ErrInUse) == busyText || openCloseReason(ErrInUse) != Busy {
		t.Error("our own stream reads as another program")
	}
	if openCloseReason(ErrNotAttached) != Unplugged || openCloseReason(denied) != Failed {
		t.Error("wrong reasons")
	}
	want := "Can't open the phone: open: permission denied"
	if runtime.GOOS == "linux" {
		want = "Can't open the phone: permission denied (Android udev rules missing?)"
	}
	if got := openErrorText("usb:A", denied); got != want && runtime.GOOS == "linux" {
		t.Errorf("got %q", got)
	}
	if got := openErrorText("usb:A", errors.New("no luck")); got != "Can't open the phone: no luck" {
		t.Errorf("got %q", got)
	}
}

func TestOneLinkPerPhone(t *testing.T) {
	fake := newFake(pixel("A"))
	e := newExclusive(fake)
	link, err := e.Open(t.Context(), "usb:A")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := e.Open(t.Context(), "usb:A"); !errors.Is(err, ErrInUse) {
		t.Fatalf("second open: %v", err)
	}
	link.Close()
	if _, err := e.Open(t.Context(), "usb:A"); err != nil {
		t.Fatalf("open after close: %v", err)
	}
	for range 2 {
		if _, err := e.Open(t.Context(), "usb:B"); !errors.Is(err, ErrNotAttached) {
			t.Fatalf("a failed open left the phone claimed: %v", err)
		}
	}
}

func TestOurOwnClaimIsNotAnotherProgram(t *testing.T) {
	fake := newFake(pixel("A"))
	fake.canTell = true
	e := newExclusive(fake)
	if _, held, known := e.HeldByOther("usb:A"); held || !known {
		t.Fatal("a free phone")
	}
	link, _ := e.Open(t.Context(), "usb:A")
	fake.set(func() { fake.held = true })
	if _, _, known := e.HeldByOther("usb:A"); known {
		t.Fatal("our claim was reported")
	}
	link.Close()
	if _, _, known := e.HeldByOther("usb:A"); known {
		t.Fatal("our claim was reported while USB lets go")
	}
	eventually(t, "released", func() bool { e.mu.Lock(); defer e.mu.Unlock(); return e.claims["usb:A"] == nil })
	e.mu.Lock()
	clear(e.released)
	e.mu.Unlock()
	if _, held, known := e.HeldByOther("usb:A"); !held || !known {
		t.Fatal("another program was not reported")
	}
}

func TestCancelledOpenFreesThePhone(t *testing.T) {
	fake := newFake(pixel("A"))
	fake.stall = true
	e := newExclusive(fake)
	ctx, cancel := context.WithCancel(t.Context())
	result := make(chan error, 1)
	go func() { _, err := e.Open(ctx, "usb:A"); result <- err }()
	receive(t, fake.stalled, "open")
	if _, err := e.Open(t.Context(), "usb:A"); !errors.Is(err, ErrInUse) {
		t.Fatal(err)
	}
	cancel()
	if err := receive(t, result, "end of the open"); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	fake.set(func() { fake.stall = false })
	if _, err := e.Open(t.Context(), "usb:A"); err != nil {
		t.Fatal(err)
	}
}

func TestErrorsStayUntilAnswerUnplugOrSwitch(t *testing.T) {
	s := newShared(true, nil)
	attach := func() { s.change(func(st *Status) { st.Devices = []DeviceStatus{deviceRow("", true)} }) }
	want := func(text string, busy bool) {
		t.Helper()
		d := s.snapshot().Devices[0]
		if got := d.LastError; (got == nil) != (text == "") || got != nil && *got != text || d.Busy != busy {
			t.Fatalf("got %v, busy %v", got, d.Busy)
		}
	}
	s.setError("usb:A", "early") // nothing to show it on, now or later
	attach()
	want("", false)

	s.setHeld("usb:A", Holder{}, true)
	want(busyText, true)
	s.setHeld("usb:A", Holder{"adb", 2034697}, true)
	want(adbBusyText, true)
	s.setHeld("usb:A", Holder{}, false)
	want("", false)
	s.setOpenError("usb:A", &heldError{ErrHeld, Holder{"adb", 2034697}})
	want(adbBusyText, true)
	s.setHeld("usb:A", Holder{}, false)
	want("", false)

	s.setError("usb:A", "stalled")
	s.setHeld("usb:A", Holder{}, false)
	attach()
	want("stalled", false)
	s.clearError("usb:A")
	want("", false)

	s.setError("usb:A", "stalled")
	s.change(func(st *Status) { st.Devices = nil })
	attach()
	want("", false)

	s.setError("usb:A", "stalled")
	s.setEnabled(false)
	want("", false)
}

func TestSwitchClearsStatusAndLateWritesDoNotUndoIt(t *testing.T) {
	var seen []Status
	s := newShared(true, func(st Status) { seen = append(seen, st) })
	publish := func() {
		s.change(func(st *Status) {
			d := deviceRow("scope-dev", true)
			d.tunneled = true
			st.Connection, st.Error, st.Devices = Connected, ptr("late"), []DeviceStatus{d}
		})
	}
	publish()
	s.change(func(*Status) {})
	if len(seen) != 1 {
		t.Fatalf("%d announcements", len(seen))
	}
	on, changed := s.enabled()
	s.setEnabled(false)
	receive(t, changed, "change")
	if on.Err() == nil || len(seen) != 2 {
		t.Fatal("not cut or not announced once")
	}
	off := s.snapshot()
	if d := off.Devices[0]; off.Connection != Disabled || off.Error != nil || d.Lease != nil || d.DeviceID != nil || d.Streaming {
		t.Fatalf("%+v", off)
	}
	publish()
	s.setError("usb:A", "late")
	if len(seen) != 2 || !reflect.DeepEqual(s.snapshot(), off) {
		t.Fatal("a late write undid the switch")
	}
	s.setEnabled(true)
	if now := s.snapshot(); now.Connection != Connecting || !reflect.DeepEqual(now.Devices, off.Devices) {
		t.Fatalf("%+v", now)
	}
	if on.Err() == nil {
		t.Fatal("turning it on again revived old streams")
	}
}

func TestStatusJSON(t *testing.T) {
	s := newShared(true, nil)
	got, _ := json.Marshal(s.snapshot())
	if want := `{"enabled":true,"connection":"connecting","error":null,"devices":[],"local_listen":null}`; string(got) != want {
		t.Errorf("got %s", got)
	}
	b := New(Options{ConfigDir: t.TempDir(), Fort: func() (string, string) { return "team", "Team Fort" }})
	if got, _ = json.Marshal(b.Status()); !strings.HasPrefix(string(got), `{"fort":"team","fort_name":"Team Fort",`) {
		t.Errorf("got %s", got)
	}
	got, _ = json.Marshal(deviceRow("ci", true))
	want := `{"local_id":"usb:A","kind":"adb","serial":"A","label":"Pixel 5","device_id":"rdev_1",` +
		`"lease":{"lease_id":"l1","lessee":"ci"},"streaming":false,"last_error":null,"busy":false}`
	if string(got) != want {
		t.Errorf("got %s", got)
	}
}

func TestTrayTexts(t *testing.T) {
	lent := deviceRow("scope-dev", true)
	lent.Lease.LentBy = ptr("owner")
	nameless := deviceRow("x", true)
	nameless.Lease.Lessee, nameless.Lease.LentBy = "", ptr("owner")
	streaming := deviceRow("", true)
	streaming.Streaming = true
	for _, c := range []struct {
		d         DeviceStatus
		end, want string
	}{
		{deviceRow("scope-dev", true), "", "Pixel 5: leased by scope-dev"},
		{lent, "14:30", "Pixel 5: lent to scope-dev until 14:30"},
		{nameless, "", "Pixel 5: lent"},
		{deviceRow("", true), "", "Pixel 5: not lent"},
		{deviceRow("", false), "", "Pixel 5: not shared"},
		{streaming, "", "Pixel 5: in use"},
	} {
		if got := TrayPhoneLabel(c.d, c.end); got != c.want {
			t.Errorf("got %q, want %q", got, c.want)
		}
	}
	if TraySummary(Status{Enabled: true}) != "Device bridge: no phone attached" || TraySummary(Status{}) != "Device bridge: off" {
		t.Error("wrong summary")
	}

	at := func(s string) time.Time {
		v, err := time.Parse(time.RFC3339, s)
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
	now := at("2026-12-24T08:00:00-06:00")
	for _, c := range []struct {
		end    string
		twelve bool
		want   string
	}{
		{"2026-12-24T14:30:00-06:00", false, "14:30"},
		{"2026-12-24T14:30:00-06:00", true, "2:30 PM"},
		{"2027-01-01T02:05:00-06:00", false, "Fri 1 Jan, 02:05"},
		{"2027-01-01T02:05:00-06:00", true, "Fri 1 Jan, 2:05 AM"},
	} {
		if got := EndText(at(c.end), now, c.twelve); got != c.want {
			t.Errorf("got %q, want %q", got, c.want)
		}
	}
}

func TestPrefs(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "new")
	if !readEnabled(dir) {
		t.Fatal("not on by default")
	}
	for _, on := range []bool{false, true} {
		if err := writeEnabled(dir, on); err != nil || readEnabled(dir) != on {
			t.Fatalf("%v was not remembered: %v", on, err)
		}
	}
	for text, want := range map[string]bool{`{}`: true, `nonsense`: true, "{\n  \"enabled\": false\n}": false} {
		if err := os.WriteFile(filepath.Join(dir, prefsFile), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		if readEnabled(dir) != want {
			t.Errorf("%s", text)
		}
	}
}
