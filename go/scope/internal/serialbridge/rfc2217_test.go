// SPDX-License-Identifier: Apache-2.0

package serialbridge

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/iotest"
	"time"
)

// fakePort writes down what happens to it, in order.
type fakePort struct {
	loopback bool // the device sends back what it gets

	mu       sync.Mutex
	log      []string
	tx       []byte
	cfg      Config
	dtr, rts bool
	brk      bool
	modem    ModemStatus
	errs     LineErrors
	refuse   error // of Configure
	rx       chan []byte
	rest     []byte
	gone     chan struct{} // unplugged
	closed   chan struct{}
	shut     func()
}

func newFakePort() *fakePort {
	p := &fakePort{cfg: DefaultConfig, rx: make(chan []byte, 1024), gone: make(chan struct{}), closed: make(chan struct{})}
	p.shut = sync.OnceFunc(func() { close(p.closed) })
	return p
}

func (p *fakePort) note(format string, args ...any) {
	p.log = append(p.log, fmt.Sprintf(format, args...))
}

func (p *fakePort) Read(b []byte) (int, error) {
	if len(p.rest) == 0 {
		select {
		case p.rest = <-p.rx:
		case <-p.gone:
			return 0, ErrNotAttached
		case <-p.closed:
			return 0, ErrClosed
		}
	}
	n := copy(b, p.rest)
	p.rest = p.rest[n:]
	return n, nil
}

func (p *fakePort) Write(b []byte) (int, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.tx = append(p.tx, b...)
	// Bytes that come in several writes are one entry.
	if last := len(p.log) - 1; last >= 0 && strings.HasPrefix(p.log[last], "tx ") {
		p.log[last] += fmt.Sprintf("%x", b)
	} else {
		p.note("tx %x", b)
	}
	if p.loopback {
		p.rx <- bytes.Clone(b)
	}
	return len(b), nil
}

func (p *fakePort) Close() error { p.shut(); return nil }

func (p *fakePort) Configure(c Config) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.refuse != nil {
		return p.refuse
	}
	p.cfg = c
	p.note("config %d %d %d %d %d", c.Baud, c.DataBits, c.Parity, c.StopBits, c.Flow)
	return nil
}

func (p *fakePort) Config() Config {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.cfg
}

func (p *fakePort) Drain() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.note("drain")
	return nil
}

func (p *fakePort) Purge(rx, tx bool) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.note("purge %v %v", rx, tx)
	return nil
}

func (p *fakePort) set(name string, line *bool, on bool) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	*line = on
	p.note("%s %v", name, on)
	return nil
}
func (p *fakePort) SetDTR(on bool) error   { return p.set("dtr", &p.dtr, on) }
func (p *fakePort) SetRTS(on bool) error   { return p.set("rts", &p.rts, on) }
func (p *fakePort) SetBreak(on bool) error { return p.set("break", &p.brk, on) }

func (p *fakePort) Outputs() (dtr, rts bool, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.dtr, p.rts, nil
}

func (p *fakePort) ModemStatus() (ModemStatus, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.modem, nil
}

func (p *fakePort) LineErrors() (LineErrors, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	e := p.errs
	p.errs = LineErrors{}
	return e, nil
}

func (p *fakePort) history() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.log)
}

// client is the other end: it writes raw Telnet and sorts what it gets.
type client struct {
	t    *testing.T
	conn net.Conn

	mu      sync.Mutex
	got     []byte   // data
	replies [][]byte // COM-PORT-OPTION, from the command on
	options [][2]byte
	change  chan struct{}
}

func (c *client) data(b []byte) error {
	c.got = append(c.got, b...)
	return nil
}

func (c *client) option(verb, option byte) error {
	c.options = append(c.options, [2]byte{verb, option})
	return nil
}

func (c *client) suboption(b []byte) error {
	if b[0] != optionComPort {
		return fmt.Errorf("option %d", b[0])
	}
	c.replies = append(c.replies, bytes.Clone(b[1:]))
	return nil
}

// serve lets a client use the port over a real connection, which has a buffer.
func serve(t *testing.T, port Port) (*client, chan error) {
	t.Helper()
	near, far := tcpPair(t)
	c := &client{t: t, conn: near, change: make(chan struct{}, 1)}
	done := make(chan error, 1)
	go func() { done <- Serve(t.Context(), far, port) }()
	go func() {
		var parser telnetParser
		buf := make([]byte, 4096)
		for {
			n, err := near.Read(buf)
			c.mu.Lock()
			if err := parser.parse(buf[:n], c); err != nil {
				t.Error(err)
			}
			c.mu.Unlock()
			select {
			case c.change <- struct{}{}:
			default:
			}
			if err != nil {
				return
			}
		}
	}()
	return c, done
}

func tcpPair(t *testing.T) (a, b net.Conn) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	if a, err = net.Dial("tcp", l.Addr().String()); err != nil {
		t.Fatal(err)
	}
	if b, err = l.Accept(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { a.Close(); b.Close() })
	return a, b
}

func (c *client) send(b []byte) {
	c.t.Helper()
	if _, err := c.conn.Write(b); err != nil {
		c.t.Fatal(err)
	}
}

// leave ends the client's side of the stream and goes on reading. A full Close
// with the server's bytes unread, or still on their way, resets the connection,
// and Serve then rightly returns that error instead of nil.
func (c *client) leave() {
	c.t.Helper()
	if err := c.conn.(*net.TCPConn).CloseWrite(); err != nil {
		c.t.Fatal(err)
	}
}

func command(code byte, value ...byte) []byte {
	b := append([]byte{telnetIAC, telnetSB, optionComPort, code}, escapeIAC(value)...)
	return append(b, telnetIAC, telnetSE)
}

// until waits for something that the client got.
func (c *client) until(what string, ok func() bool) {
	c.t.Helper()
	timeout := time.After(10 * time.Second)
	for {
		c.mu.Lock()
		done := ok()
		c.mu.Unlock()
		if done {
			return
		}
		select {
		case <-c.change:
		case <-timeout:
			c.mu.Lock()
			defer c.mu.Unlock()
			c.t.Fatalf("no %s; data %x, replies %v, options %v", what, c.got, c.replies, c.options)
		}
	}
}

func (c *client) wantData(want []byte) {
	c.t.Helper()
	c.until(fmt.Sprintf("data %x", want), func() bool { return len(c.got) >= len(want) })
	c.mu.Lock()
	defer c.mu.Unlock()
	if !bytes.Equal(c.got, want) {
		c.t.Errorf("data %x, want %x", c.got, want)
	}
	c.got = nil
}

// ask sends a command and wants the next reply to be this one.
func (c *client) ask(code byte, value, want []byte) {
	c.t.Helper()
	c.mu.Lock()
	c.replies = nil
	c.mu.Unlock()
	c.send(command(code, value...))
	c.until(fmt.Sprintf("reply to %d", code), func() bool { return len(c.replies) > 0 })
	c.mu.Lock()
	defer c.mu.Unlock()
	if !bytes.Equal(c.replies[0], append([]byte{code + 100}, want...)) {
		c.t.Errorf("command %d %v: reply %v, want %v", code, value, c.replies[0], want)
	}
}

func wantEnd(t *testing.T, done chan error, want error) {
	t.Helper()
	select {
	case err := <-done:
		if !errors.Is(err, want) {
			t.Errorf("ended with %v, want %v", err, want)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("still serving")
	}
}

func everyByte() []byte {
	var b []byte
	for i := range 256 {
		b = append(b, byte(i))
	}
	b = append(b, 255, 255, 255, 0, 255, telnetSE, 255, telnetSB, 13, 0, 13, 10)
	return b
}

// recorder is a telnetHandler.
type recorder struct {
	got    []byte
	events []string
}

func (r *recorder) data(b []byte) error {
	r.got = append(r.got, b...)
	return nil
}
func (r *recorder) option(verb, option byte) error {
	r.events = append(r.events, fmt.Sprintf("%d: %d %d", len(r.got), verb, option))
	return nil
}
func (r *recorder) suboption(b []byte) error {
	r.events = append(r.events, fmt.Sprintf("%d: %x", len(r.got), b))
	return nil
}

func TestParserAtEveryBoundary(t *testing.T) {
	data := everyByte()
	var stream []byte
	stream = append(stream, escapeIAC(data)...)
	stream = append(stream, command(comSetBaudRate, 0, 255, 255, 0)...)
	stream = append(stream, telnetIAC, 241) // NOP
	stream = append(stream, 'a', telnetIAC, telnetWILL, optionComPort, 'b')
	// Cut short by a command of its own.
	stream = append(stream, telnetIAC, telnetSB, optionComPort, 1, telnetIAC, telnetDO, 0, 'c')
	// Longer than any.
	stream = append(stream, command(comSignature, make([]byte, 2*maxSuboption)...)...)
	stream = append(stream, 'd')
	n := len(data)
	want := []string{fmt.Sprintf("%d: 2c0100ffff00", n), fmt.Sprintf("%d: 251 44", n+1), fmt.Sprintf("%d: 253 0", n+2)}
	check := func(name string, chunks ...[]byte) {
		t.Helper()
		var p telnetParser
		var r recorder
		for _, c := range chunks {
			if err := p.parse(bytes.Clone(c), &r); err != nil {
				t.Fatal(err)
			}
		}
		if !bytes.Equal(r.got, append(bytes.Clone(data), "abcd"...)) || !slices.Equal(r.events, want) {
			t.Errorf("%s: %x, %v", name, r.got, r.events)
		}
	}
	for i := range stream {
		check(fmt.Sprintf("cut at %d", i), stream[:i], stream[i:])
	}
	var single [][]byte
	for _, c := range stream {
		single = append(single, []byte{c})
	}
	check("byte by byte", single...)
}

func TestTransparency(t *testing.T) {
	p := newFakePort()
	c, _ := serve(t, p)
	data := everyByte()
	for _, b := range escapeIAC(data) { // so that most chunks are one byte
		c.send([]byte{b})
	}
	c.ask(comSetDataSize, []byte{0}, []byte{8}) // everything before it has arrived
	p.mu.Lock()
	if !bytes.Equal(p.tx, data) {
		t.Errorf("to the device: %x", p.tx)
	}
	p.mu.Unlock()
	for _, b := range data {
		p.rx <- []byte{b}
	}
	p.rx <- data
	c.wantData(append(bytes.Clone(data), data...))
}

func TestNegotiation(t *testing.T) {
	c, _ := serve(t, newFakePort())
	offers := [][2]byte{{telnetWILL, optionBinary}, {telnetDO, optionBinary}, {telnetWILL, optionSGA}, {telnetDO, optionSGA}, {telnetDO, optionComPort}}
	c.until("offers", func() bool { return len(c.options) >= len(offers) })
	c.mu.Lock()
	if !slices.Equal(c.options, offers) {
		t.Errorf("offers %v", c.options)
	}
	c.options = nil
	c.mu.Unlock()
	say := func(verb, option byte) { c.send([]byte{telnetIAC, verb, option}) }
	for range 2 { // answers to the offers get none
		say(telnetDO, optionBinary)
		say(telnetWILL, optionBinary)
		say(telnetWILL, optionComPort)
	}
	say(telnetDO, optionComPort)
	say(telnetWILL, 24)
	say(telnetDO, 1)
	say(telnetWONT, optionBinary)
	say(telnetWONT, optionBinary)
	say(telnetWONT, 24)
	say(telnetDO, 99)
	want := [][2]byte{{telnetWILL, optionComPort}, {telnetDONT, 24}, {telnetWONT, 1}, {telnetDONT, optionBinary}, {telnetWONT, 99}}
	c.until("answers", func() bool { return len(c.options) >= len(want) })
	c.mu.Lock()
	defer c.mu.Unlock()
	if !slices.Equal(c.options, want) {
		t.Errorf("answers %v, want %v", c.options, want)
	}
	if len(c.replies) != 1 || !bytes.Equal(c.replies[0], []byte{107, 0}) {
		t.Errorf("the modem lines at the start: %v", c.replies)
	}
}

func TestSettings(t *testing.T) {
	p := newFakePort()
	c, _ := serve(t, p)
	baud := func(n uint32) []byte { return binary.BigEndian.AppendUint32(nil, n) }
	c.ask(comSignature, nil, []byte(signature))
	c.ask(comSetBaudRate, baud(0), baud(115200))
	c.ask(comSetBaudRate, baud(0x0100ff), baud(0x0100ff)) // with an IAC in it
	c.ask(comSetBaudRate, baud(1<<31), baud(1<<31-1))     // the most there is
	c.ask(comSetBaudRate, baud(9600), baud(9600))
	for _, s := range []struct {
		code, last, own byte
	}{{comSetDataSize, 8, 8}, {comSetParity, 5, 1}, {comSetStopSize, 3, 1}} {
		first := byte(1)
		if s.code == comSetDataSize {
			first = 5
		}
		c.ask(s.code, []byte{0}, []byte{s.own})
		for v := first; v <= s.last; v++ {
			c.ask(s.code, []byte{v}, []byte{v})
		}
		c.ask(s.code, []byte{s.last + 1}, []byte{s.last}) // no such value
		c.ask(s.code, []byte{0}, []byte{s.last})
	}
	want := Config{Baud: 9600, DataBits: 8, Parity: ParitySpace, StopBits: OnePointFiveStopBits}
	if p.Config() != want {
		t.Errorf("%+v", p.Config())
	}

	// The client learns what holds when the port refuses.
	p.mu.Lock()
	p.refuse = ErrUnsupported
	p.mu.Unlock()
	c.ask(comSetBaudRate, baud(300), baud(9600))
	c.ask(comSetParity, []byte{1}, []byte{5})
	c.ask(comSetControl, []byte{controlHardwareFlow}, []byte{controlNoFlow})
}

func TestControl(t *testing.T) {
	p := newFakePort()
	c, _ := serve(t, p)
	for _, s := range [][2]byte{
		{controlAskFlow, controlNoFlow}, {controlHardwareFlow, controlHardwareFlow}, {controlAskFlow, controlHardwareFlow},
		{controlAskInboundFlow, controlInboundHardwareFlow}, {controlInboundNoFlow, controlInboundHardwareFlow},
		{controlSoftwareFlow, controlSoftwareFlow}, {controlDCDFlow, controlSoftwareFlow}, {controlNoFlow, controlNoFlow},
		{controlAskBreak, controlBreakOff}, {controlBreakOn, controlBreakOn}, {controlAskBreak, controlBreakOn}, {controlBreakOff, controlBreakOff},
		{controlAskDTR, controlDTROff}, {controlDTROn, controlDTROn}, {controlAskDTR, controlDTROn}, {controlAskRTS, controlRTSOff},
		{controlRTSOn, controlRTSOn}, {controlDTROff, controlDTROff}, {controlAskRTS, controlRTSOn}, {controlRTSOff, controlRTSOff},
	} {
		c.ask(comSetControl, []byte{s[0]}, []byte{s[1]})
	}
}

func TestNothingChangesUnasked(t *testing.T) {
	p := newFakePort()
	c, done := serve(t, p)
	c.send([]byte{telnetIAC, telnetWILL, optionComPort})
	c.until("modem lines", func() bool { return len(c.replies) > 0 })
	c.ask(comSetControl, []byte{controlAskDTR}, []byte{controlDTROff})
	c.ask(comSetControl, []byte{controlAskRTS}, []byte{controlRTSOff})
	c.ask(comSetDataSize, []byte{8}, []byte{8}) // as it is
	if log := p.history(); len(log) != 0 {
		t.Errorf("the port got %v", log)
	}
	c.leave()
	wantEnd(t, done, nil)
	if log := p.history(); !slices.Equal(log, []string{"drain"}) {
		t.Errorf("in the end the port got %v", log)
	}
}

// A bootloader's reset pulse, its first frame and a new rate, in one packet and
// in as many as there are bytes.
func TestOrder(t *testing.T) {
	var stream []byte
	for _, b := range [][]byte{
		[]byte("app"), command(comSetControl, controlDTROff), command(comSetControl, controlRTSOn),
		command(comSetControl, controlDTROn), command(comSetControl, controlRTSOff), command(comPurgeData, 1),
		{0xc0, 0x00, 0x08, 0xc0}, command(comSetBaudRate, 0, 7, 8, 0), {0x55},
		command(comSetControl, controlBreakOn), command(comSetControl, controlBreakOff), {0xaa},
	} {
		stream = append(stream, b...)
	}
	want := []string{
		"tx 617070", "drain", "dtr false", "drain", "rts true", "drain", "dtr true", "drain", "rts false", "purge true false",
		"tx c00008c0", "config 460800 8 0 0 0", "tx 55", "drain", "break true", "drain", "break false", "tx aa", "drain",
	}
	for name, slow := range map[string]bool{"at once": false, "byte by byte": true} {
		t.Run(name, func(t *testing.T) {
			p := newFakePort()
			near, far := tcpPair(t)
			var conn io.ReadWriteCloser = far
			if slow {
				conn = struct {
					io.Reader
					io.Writer
					io.Closer
				}{iotest.OneByteReader(far), far, far}
			}
			go io.Copy(io.Discard, near)
			if _, err := near.Write(stream); err != nil {
				t.Fatal(err)
			}
			if err := near.(*net.TCPConn).CloseWrite(); err != nil {
				t.Fatal(err)
			}
			if err := Serve(t.Context(), conn, p); err != nil {
				t.Error(err)
			}
			if got := p.history(); !slices.Equal(got, want) {
				t.Errorf("got  %q\nwant %q", got, want)
			}
		})
	}
}

func TestNotifications(t *testing.T) {
	p := newFakePort()
	c, _ := serve(t, p)
	c.send([]byte{telnetIAC, telnetWILL, optionComPort})
	next := func(want ...byte) {
		t.Helper()
		c.until("notification", func() bool { return len(c.replies) > 0 })
		c.mu.Lock()
		defer c.mu.Unlock()
		if !bytes.Equal(c.replies[0], want) {
			t.Errorf("%v, want %v", c.replies[0], want)
		}
		c.replies = c.replies[1:]
	}
	set := func(f func()) {
		p.mu.Lock()
		defer p.mu.Unlock()
		f()
	}
	next(107, 0)
	set(func() { p.modem = ModemStatus{CTS: true, RI: true} })
	next(107, modemOnCTS|modemOnRI|modemDeltaCTS)
	set(func() { p.modem = ModemStatus{CTS: true, DCD: true} })
	next(107, modemOnCTS|modemOnDCD|modemDeltaDCD|modemRingEnd)
	c.ask(comNotifyModemState, nil, []byte{modemOnCTS | modemOnDCD})
	c.ask(comSetModemMask, []byte{modemOnDSR}, []byte{modemOnDSR})
	c.ask(comSetLineMask, []byte{lineFraming | lineBreak}, []byte{lineFraming | lineBreak})
	c.mu.Lock()
	c.replies = nil
	c.mu.Unlock()
	set(func() { p.modem.CTS = false; p.errs = LineErrors{Parity: true} }) // both masked
	time.Sleep(3 * statusInterval)
	set(func() { p.errs = LineErrors{Break: true, Overrun: true} })
	next(106, lineBreak)
	set(func() { p.modem.DSR = true })
	next(107, modemOnDSR)
	c.ask(comNotifyLineState, nil, []byte{0})
}

func TestSuspendAndPurge(t *testing.T) {
	p := newFakePort()
	c, _ := serve(t, p)
	c.send(command(comSuspend))
	c.ask(comSetDataSize, []byte{0}, []byte{8})
	p.rx <- []byte("old")
	time.Sleep(50 * time.Millisecond)
	c.mu.Lock()
	if len(c.got) != 0 {
		t.Errorf("while suspended: %q", c.got)
	}
	c.mu.Unlock()
	c.ask(comPurgeData, []byte{3}, []byte{3})
	p.rx <- []byte("new")
	c.send(command(comResume))
	c.wantData([]byte("new"))
	if log := p.history(); !slices.Equal(log, []string{"purge true true"}) {
		t.Errorf("%v", log)
	}
}

func TestTeardown(t *testing.T) {
	closed := func(p *fakePort) {
		t.Helper()
		select {
		case <-p.closed:
		default:
			t.Error("the port is still open")
		}
	}
	t.Run("unplugged", func(t *testing.T) {
		p := newFakePort()
		c, done := serve(t, p)
		p.rx <- []byte("last words")
		c.wantData([]byte("last words"))
		close(p.gone)
		wantEnd(t, done, ErrNotAttached)
		closed(p)
	})
	t.Run("unplugged while suspended", func(t *testing.T) {
		p := newFakePort()
		c, done := serve(t, p)
		c.send(command(comSuspend))
		c.ask(comSetDataSize, []byte{0}, []byte{8})
		p.rx <- []byte("held")
		time.Sleep(20 * time.Millisecond)
		c.leave()
		wantEnd(t, done, nil)
		closed(p)
	})
	t.Run("the client leaves in the middle of a command", func(t *testing.T) {
		p := newFakePort()
		c, done := serve(t, p)
		c.send([]byte{'x', telnetIAC, telnetSB, optionComPort})
		c.leave()
		wantEnd(t, done, nil)
		closed(p)
		if string(p.tx) != "x" {
			t.Errorf("the device got %q", p.tx)
		}
	})
	t.Run("a client that reads nothing", func(t *testing.T) {
		p := newFakePort()
		near, far := net.Pipe() // no buffer: even the first offer waits
		defer near.Close()
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan error, 1)
		go func() { done <- Serve(ctx, far, p) }()
		p.rx <- []byte("data")
		time.Sleep(3 * statusInterval)
		cancel()
		wantEnd(t, done, context.Canceled)
		closed(p)
	})
}

// pyserial is what esptool and most other programs use.
func TestPyserial(t *testing.T) {
	python, err := exec.LookPath("python3")
	if err != nil {
		t.Skip("needs python3")
	}
	if err := exec.Command(python, "-c", "import serial.rfc2217").Run(); err != nil {
		t.Skip("needs pyserial")
	}
	p := newFakePort()
	p.loopback = true
	p.modem = ModemStatus{CTS: true}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	done := make(chan error, 1)
	go func() {
		conn, err := l.Accept()
		if err != nil {
			done <- err
			return
		}
		done <- Serve(t.Context(), conn, p)
	}()
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, python, "-c", `
import sys, time, serial
s = serial.serial_for_url(sys.argv[1], baudrate=57600, bytesize=7, parity='E', stopbits=2, timeout=10)
data = bytes(range(256)) + b'\xff\xff\xff\x00\r\n\r\x00'
s.write(data)
got = s.read(len(data))
assert got == data, got
s.baudrate = 921600
s.dtr = False
s.rts = True
s.write(b'sync')
assert s.read(4) == b'sync'
assert s.cts and not s.cd
s.reset_input_buffer()
s.close()
`, "rfc2217://"+l.Addr().String()).CombinedOutput()
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	wantEnd(t, done, nil)
	if c := p.Config(); c != (Config{Baud: 921600, DataBits: 7, Parity: ParityEven, StopBits: TwoStopBits}) {
		t.Errorf("%+v", c)
	}
	log := strings.Join(p.history(), ", ")
	if !strings.Contains(log, "dtr false, drain, rts true, tx 73796e63") {
		t.Error(log)
	}
}
