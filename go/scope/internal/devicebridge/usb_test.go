// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"bytes"
	"encoding/binary"
	"strings"
	"sync"
	"testing"
)

func packet(command string, payload []byte) []byte {
	var h [adbHeaderLen]byte
	copy(h[:], command)
	binary.LittleEndian.PutUint32(h[12:], uint32(len(payload)))
	binary.LittleEndian.PutUint32(h[20:], ^binary.LittleEndian.Uint32(h[:]))
	return append(h[:], payload...)
}

func TestFramer(t *testing.T) {
	var f adbFramer
	push := func(p []byte, want ...string) {
		t.Helper()
		got, err := f.push(p)
		if err != nil || len(got) != len(want) {
			t.Fatalf("got %d packets, %v", len(got), err)
		}
		for i, w := range want {
			if string(got[i].payload) != w {
				t.Fatalf("payload %q", got[i].payload)
			}
		}
	}
	long := strings.Repeat("7", 300)
	a, b, c := packet("CNXN", []byte("host::\x00")), packet("OKAY", nil), packet("WRTE", []byte(long))
	push(a, "host::\x00")
	push(b[:10])
	push(append(bytes.Clone(b[10:]), c[:100]...), "")
	push(append(bytes.Clone(c[100:]), a...), long, "host::\x00")
	if len(f.buf) != 0 {
		t.Fatal("bytes left")
	}

	bad := packet("OPEN", nil)
	bad[20] ^= 1
	if _, err := new(adbFramer).push(bad); err == nil {
		t.Error("took a bad magic")
	}
	huge := packet("WRTE", nil)
	binary.LittleEndian.PutUint32(huge[12:], maxADBPayload+1)
	if _, err := new(adbFramer).push(huge); err == nil {
		t.Error("took a huge payload")
	}
}

func TestTransfersEndWithAnEmptyOneWhenFull(t *testing.T) {
	for _, c := range []struct {
		payload, maxPacket int
		want               []int
	}{
		{0, 512, []int{24}},
		{512, 512, []int{24, 512, 0}},
		{512, 1024, []int{24, 512}},
		{512, 64, []int{24, 512, 0}},
		{513, 512, []int{24, 513}},
		{64, 0, []int{24, 64}},
	} {
		p := adbPacket{make([]byte, adbHeaderLen), make([]byte, c.payload)}
		got := usbTransfers(p, c.maxPacket)
		if len(got) != len(c.want) {
			t.Fatalf("%+v: %d transfers", c, len(got))
		}
		for i := range got {
			if len(got[i]) != c.want[i] {
				t.Errorf("%+v: transfer %d has %d bytes", c, i, len(got[i]))
			}
		}
	}
}

// phoneDescriptors: configuration 1 has MTP and ADB, configuration 2 only ADB.
var phoneDescriptors = bytes.Join([][]byte{
	{18, 1, 0, 2, 0, 0, 0, 64, 0xd1, 0x18, 0xe7, 0x4e, 0, 4, 1, 2, 3, 2},
	{9, 2, 0, 0, 2, 1, 0, 0x80, 250},
	{9, 4, 0, 0, 3, 0xff, 0xff, 0, 0}, {7, 5, 0x81, 2, 0, 2, 0}, {7, 5, 0x01, 2, 0, 2, 0},
	{9, 4, 1, 0, 3, 0xff, 0x42, 1, 0}, {7, 5, 0x83, 3, 8, 0, 4}, {7, 5, 0x02, 2, 0, 2, 0}, {7, 5, 0x82, 2, 0, 2, 0},
	{9, 2, 0, 0, 1, 2, 0, 0x80, 250},
	{9, 4, 0, 0, 2, 0xff, 0x42, 1, 0}, {7, 5, 0x84, 2, 0, 4, 0}, {7, 5, 0x03, 2, 0, 4, 0},
}, nil)

func TestFindADB(t *testing.T) {
	for configuration, want := range map[byte]adbInterface{
		1: {number: 1, in: 0x82, out: 0x02, maxPacket: 512},
		2: {number: 0, in: 0x84, out: 0x03, maxPacket: 1024},
	} {
		if got, ok, complete := findADB(phoneDescriptors, configuration); got != want || !ok || !complete {
			t.Errorf("configuration %d: %+v %v %v", configuration, got, ok, complete)
		}
	}
	if _, ok, _ := findADB(phoneDescriptors, 0); ok {
		t.Error("found ADB in a phone without a configuration")
	}
	for n := range phoneDescriptors { // cut off anywhere
		findADB(phoneDescriptors[:n], 1)
	}
	if isADBInterface(0xff, 0x42, 3) || isADBInterface(8, 6, 0x50) {
		t.Error("fastboot or storage taken for ADB")
	}
}

func TestLocalNames(t *testing.T) {
	d := usbDevice{vendor: 0x18d1, product: 0x4ee7, address: 7, serial: " A1 ", label: "Pixel 5"}
	if got := d.local(); got.LocalID != "usb:A1" || got.Serial != "A1" || got.Label != "Pixel 5" {
		t.Errorf("%+v", got)
	}
	d.serial, d.label = "\xff", " "
	if got := d.local(); got.LocalID != "usb:18d1:4ee7@7" || got.Serial != "" || got.Label != "Android device" {
		t.Errorf("%+v", got)
	}
}

type fakePipes struct {
	in, out  chan []byte
	inError  chan error
	outError chan error
	aborted  chan struct{}
	once     sync.Once
	closed   chan struct{}
}

func newFakePipes() *fakePipes {
	return &fakePipes{make(chan []byte), make(chan []byte), make(chan error, 1), make(chan error, 1), make(chan struct{}), sync.Once{}, make(chan struct{})}
}

func (p *fakePipes) Read() ([]byte, error) {
	select {
	case b := <-p.in:
		return b, nil
	case err := <-p.inError:
		return nil, err
	case <-p.aborted:
		return nil, errCancelled
	}
}

func (p *fakePipes) Write(b []byte) error {
	select {
	case p.out <- b:
		return nil
	case err := <-p.outError:
		return err
	case <-p.aborted:
		return errCancelled
	}
}
func (p *fakePipes) Abort() { p.once.Do(func() { close(p.aborted) }) }
func (p *fakePipes) Close() { close(p.closed) }

var testADB = adbInterface{number: 1, in: 0x81, out: 0x02, maxPacket: 512}

func TestLinkFailuresNameTheEndpoint(t *testing.T) {
	for _, c := range []struct {
		fail func(*testing.T, *fakePipes, *usbLink)
		want LinkEvent
	}{
		{func(_ *testing.T, p *fakePipes, _ *usbLink) { p.inError <- errDisconnected },
			LinkEvent{Closed: Unplugged, Error: "USB read on endpoint 0x81 failed: device disconnected"}},
		{func(t *testing.T, p *fakePipes, l *usbLink) {
			p.outError <- errStalled
			l.Write(t.Context(), packet("OKAY", nil))
		},
			LinkEvent{Closed: Failed, Error: "USB write of 24 bytes on endpoint 0x02 failed: endpoint stalled"}},
		{func(t *testing.T, _ *fakePipes, l *usbLink) { l.Write(t.Context(), make([]byte, adbHeaderLen)) },
			LinkEvent{Closed: Failed, Error: "bad data for USB endpoint 0x02: ADB header has a bad magic"}},
	} {
		p := newFakePipes()
		l := newUSBLink(p, testADB)
		c.fail(t, p, l)
		got := receive(t, l.Events(), "end")
		if got.Closed != c.want.Closed || got.Error != c.want.Error {
			t.Errorf("got %+v", got)
		}
		receive(t, l.Released(), "release")
		receive(t, p.closed, "close")
		if l.Write(t.Context(), []byte("x")) {
			t.Error("wrote to a link that has ended")
		}
	}
}

func TestLinkRelaysAndCloses(t *testing.T) {
	p := newFakePipes()
	l := newUSBLink(p, testADB)
	p.in <- []byte("hello")
	if got := receive(t, l.Events(), "data"); string(got.Data) != "hello" {
		t.Fatalf("%+v", got)
	}
	l.Write(t.Context(), packet("WRTE", make([]byte, 512)))
	for _, want := range []int{24, 512, 0} {
		if got := receive(t, p.out, "transfer"); len(got) != want {
			t.Fatalf("%d bytes, not %d", len(got), want)
		}
	}
	// A transfer that the phone never takes does not keep the link open.
	l.Write(t.Context(), packet("OKAY", nil))
	l.Close()
	l.Close()
	receive(t, l.Released(), "release")
	if ev := receive(t, l.Events(), "end"); ev.Closed != "" {
		t.Errorf("our own close reads as a failure: %+v", ev)
	}
}
