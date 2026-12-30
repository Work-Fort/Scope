// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"errors"
	"runtime"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/devicebridge"
	"github.com/Work-Fort/Scope/go/scope/internal/serialbridge"
)

// echoPort is a board that sends back what it gets.
type echoPort struct {
	data         chan []byte
	gone, closed chan struct{}
	once         sync.Once
}

func newEchoPort() *echoPort {
	return &echoPort{data: make(chan []byte, 16), gone: make(chan struct{}), closed: make(chan struct{})}
}
func (p *echoPort) Read(b []byte) (int, error) {
	select {
	case d := <-p.data:
		return copy(b, d), nil
	case <-p.gone:
		return 0, serialbridge.ErrNotAttached
	case <-p.closed:
		return 0, serialbridge.ErrClosed
	}
}
func (p *echoPort) Write(b []byte) (int, error)         { p.data <- slices.Clone(b); return len(b), nil }
func (p *echoPort) Close() error                        { p.once.Do(func() { close(p.closed) }); return nil }
func (p *echoPort) Configure(serialbridge.Config) error { return nil }
func (p *echoPort) Config() serialbridge.Config         { return serialbridge.DefaultConfig }
func (p *echoPort) Drain() error                        { return nil }
func (p *echoPort) Purge(rx, tx bool) error             { return nil }
func (p *echoPort) SetDTR(bool) error                   { return nil }
func (p *echoPort) SetRTS(bool) error                   { return nil }
func (p *echoPort) SetBreak(bool) error                 { return nil }
func (p *echoPort) Outputs() (dtr, rts bool, err error) { return false, false, nil }
func (p *echoPort) ModemStatus() (serialbridge.ModemStatus, error) {
	return serialbridge.ModemStatus{}, nil
}
func (p *echoPort) LineErrors() (serialbridge.LineErrors, error) {
	return serialbridge.LineErrors{}, nil
}

type fakeSerial struct {
	ports []serialbridge.PortInfo
	port  *echoPort
	err   error

	mu   sync.Mutex
	by   serialbridge.Holder
	held bool
}

func (f *fakeSerial) List() ([]serialbridge.PortInfo, error) { return f.ports, nil }
func (f *fakeSerial) Open(_ context.Context, id string, _ serialbridge.Config) (serialbridge.Port, error) {
	if f.err != nil {
		return nil, f.err
	}
	if id != f.ports[0].ID {
		return nil, serialbridge.ErrNotAttached
	}
	return f.port, nil
}
func (f *fakeSerial) HeldByOther(string) (serialbridge.Holder, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.by, f.held
}

func within[T any](t *testing.T, c <-chan T, what string) (v T) {
	t.Helper()
	select {
	case v = <-c:
	case <-time.After(10 * time.Second):
		t.Fatalf("no %s in time", what)
	}
	return v
}

func TestSerialPortsOfTheBridge(t *testing.T) {
	f := &fakeSerial{ports: []serialbridge.PortInfo{
		{ID: "10c4:ea60:AB12", Persistable: true, PhysicalPortID: "port:x", Name: "ttyUSB0", Label: "CP2102"},
		{ID: "session:abc", PhysicalPortID: "port:y", Name: "ttyUSB1"},
	}}
	got, err := newSerialPorts(f).List()
	want := []devicebridge.LocalDevice{
		{LocalID: "serial:10c4:ea60:AB12", Kind: "serial", Serial: "10c4:ea60:AB12", Label: "CP2102 (ttyUSB0)"},
		{LocalID: "serial:session:abc", Kind: "serial", Serial: "session:abc", Label: "ttyUSB1", SessionOnly: true},
	}
	if err != nil || !slices.Equal(got, want) {
		t.Errorf("%+v %v", got, err)
	}
	for from, to := range map[error]error{
		serialbridge.ErrHeld: devicebridge.ErrHeld,
		&serialbridge.HeldError{Err: serialbridge.ErrHeld}: devicebridge.ErrHeld,
		serialbridge.ErrInUse:                              devicebridge.ErrInUse,
		serialbridge.ErrNotAttached:                        devicebridge.ErrNotAttached,
	} {
		f.err = from
		if _, err := newSerialPorts(f).Open(t.Context(), got[0].LocalID); !errors.Is(err, to) {
			t.Errorf("%v became %v", from, err)
		}
	}
}

func TestASerialStream(t *testing.T) {
	f := &fakeSerial{ports: []serialbridge.PortInfo{{ID: "a"}}, port: newEchoPort()}
	open := func() devicebridge.Link {
		link, err := newSerialPorts(f).Open(t.Context(), "serial:a")
		if err != nil {
			t.Fatal(err)
		}
		return link
	}
	link := open()
	if first := within(t, link.Events(), "negotiation"); len(first.Data) == 0 || first.Data[0] != 255 {
		t.Fatalf("no RFC 2217: %+v", first)
	}
	// 0xff is doubled on the stream and single on the line.
	if !link.Write(t.Context(), []byte{'a', 255, 255, 'b'}) {
		t.Fatal("not taken")
	}
	var echo []byte
	for len(echo) < 4 {
		echo = append(echo, within(t, link.Events(), "echo").Data...)
	}
	if string(echo) != "a\xff\xffb" {
		t.Fatalf("%q", echo)
	}
	link.Close()
	link.Close()
	within(t, link.Released(), "release")
	within(t, f.port.closed, "close of the port")
	if link.Write(t.Context(), []byte("x")) {
		t.Error("took bytes after the end")
	}

	f.port = newEchoPort()
	link = open()
	within(t, link.Events(), "negotiation")
	close(f.port.gone)
	if last := within(t, link.Events(), "end"); last.Closed != devicebridge.Unplugged {
		t.Errorf("%+v", last)
	}
	if _, open := <-link.Events(); open {
		t.Error("events go on")
	}
}

func TestThePortsHolder(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("only Linux tells")
	}
	f := &fakeSerial{}
	s := newSerialPorts(f)
	look := func() (devicebridge.Holder, bool, bool) {
		s.mu.Lock()
		if h := s.held["serial:a"]; h != nil {
			h.asked = time.Time{}
		}
		s.mu.Unlock()
		s.HeldByOther("serial:a")
		for {
			s.mu.Lock()
			looking := s.held["serial:a"].looking
			s.mu.Unlock()
			if !looking {
				return s.HeldByOther("serial:a")
			}
			time.Sleep(time.Millisecond)
		}
	}
	if _, held, known := look(); held || known {
		t.Error("finding nobody proves nothing")
	}
	f.mu.Lock()
	f.by, f.held = serialbridge.Holder{Name: "screen", PID: 812}, true
	f.mu.Unlock()
	if by, held, known := look(); by.Name != "screen" || by.PID != 812 || !held || !known {
		t.Error(by, held, known)
	}
	f.mu.Lock()
	f.by, f.held = serialbridge.Holder{}, false
	f.mu.Unlock()
	if _, held, known := look(); held || !known {
		t.Error("not free again")
	}
}
