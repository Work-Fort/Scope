// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"unicode/utf8"
)

const (
	adbHeaderLen = 24
	// maxADBPayload is adb's own MAX_PAYLOAD.
	maxADBPayload = 1 << 20

	usbDescriptorConfig    = 2
	usbDescriptorInterface = 4
	usbDescriptorEndpoint  = 5
)

func isADBInterface(class, subclass, protocol byte) bool {
	return class == 0xff && subclass == 0x42 && protocol == 0x01
}

// adbInterface is where a phone's adbd listens.
type adbInterface struct {
	number  byte
	in, out byte
	// maxPacket is of the OUT endpoint.
	maxPacket int
}

// findADB looks in raw descriptors, as in sysfs: the device's, then each
// configuration's with all that belongs to it. complete is false when the ADB
// interface lacks a bulk endpoint.
func findADB(raw []byte, configuration byte) (found adbInterface, ok, complete bool) {
	active, inside := false, false
	for len(raw) >= 2 {
		n := int(raw[0])
		if n < 2 || n > len(raw) {
			break
		}
		d := raw[:n]
		raw = raw[n:]
		switch {
		case d[1] == usbDescriptorConfig && n >= 6:
			active, inside = d[5] == configuration, false
		case d[1] == usbDescriptorInterface && n >= 9:
			if ok {
				return found, true, found.in != 0 && found.out != 0
			}
			// Only what the interface offers without a change of its setting.
			inside = active && d[3] == 0 && isADBInterface(d[5], d[6], d[7])
			if inside {
				found, ok = adbInterface{number: d[2]}, true
			}
		case d[1] == usbDescriptorEndpoint && n >= 7 && inside && d[3]&3 == 2:
			if d[2]&0x80 != 0 {
				if found.in == 0 {
					found.in = d[2]
				}
			} else if found.out == 0 {
				found.out = d[2]
				found.maxPacket = int(binary.LittleEndian.Uint16(d[4:]) & 0x7ff)
			}
		}
	}
	return found, ok, found.in != 0 && found.out != 0
}

// usbDevice is what a system tells about a phone without opening it.
type usbDevice struct {
	vendor, product uint16
	address         int
	serial, label   string
}

// clean drops text that is not UTF-8, as it could not be sent on.
func clean(s string) string {
	if !utf8.ValidString(s) {
		return ""
	}
	return strings.TrimSpace(s)
}

// local names a phone by its serial if it has one, else by its place on the bus.
func (d usbDevice) local() LocalDevice {
	serial, label := clean(d.serial), clean(d.label)
	id := "usb:" + serial
	if serial == "" {
		id = fmt.Sprintf("usb:%04x:%04x@%d", d.vendor, d.product, d.address)
	}
	if label == "" {
		label = "Android device"
	}
	return LocalDevice{LocalID: id, Kind: adbKind, Serial: serial, Label: label}
}

type adbPacket struct{ header, payload []byte }

// adbFramer cuts the bytes from the fort, the same that adb sends over TCP, into
// ADB packets, because adbd expects each in USB transfers of its own.
type adbFramer struct{ buf []byte }

func (f *adbFramer) push(p []byte) ([]adbPacket, error) {
	f.buf = append(f.buf, p...)
	var out []adbPacket
	at := 0
	for len(f.buf)-at >= adbHeaderLen {
		h := f.buf[at : at+adbHeaderLen]
		if binary.LittleEndian.Uint32(h[20:]) != ^binary.LittleEndian.Uint32(h) {
			return nil, errors.New("ADB header has a bad magic")
		}
		n := binary.LittleEndian.Uint32(h[12:])
		if n > maxADBPayload {
			return nil, fmt.Errorf("ADB payload of %d bytes is too large", n)
		}
		end := at + adbHeaderLen + int(n)
		if len(f.buf) < end {
			break
		}
		out = append(out, adbPacket{slices.Clone(h), slices.Clone(f.buf[at+adbHeaderLen : end])})
		at = end
	}
	f.buf = slices.Delete(f.buf, 0, at)
	return out, nil
}

// usbTransfers are the bulk OUT transfers of a packet. An empty one follows a
// transfer that fills its last USB packet, so that the phone sees where it ends.
func usbTransfers(p adbPacket, maxPacket int) [][]byte {
	var out [][]byte
	for _, t := range [][]byte{p.header, p.payload} {
		if len(t) == 0 {
			continue
		}
		out = append(out, t)
		if maxPacket > 0 && len(t)%maxPacket == 0 {
			out = append(out, nil)
		}
	}
	return out
}

// Why a bulk transfer failed.
var (
	errCancelled    = errors.New("transfer was cancelled")
	errStalled      = errors.New("endpoint stalled")
	errDisconnected = errors.New("device disconnected")
	errFault        = errors.New("hardware fault or protocol violation")
)

// usbPipes are the two bulk endpoints of a claimed ADB interface.
type usbPipes interface {
	// Read returns the bytes of the next IN transfer.
	Read() ([]byte, error)
	// Write does one OUT transfer.
	Write(p []byte) error
	// Abort makes Read and Write return, now and from now on. It does not wait.
	Abort()
	// Close gives the interface back. It is called once, after Read and Write
	// have returned, and waits a limited time for pending transfers.
	Close()
}

type usbLink struct {
	pipes    usbPipes
	adb      adbInterface
	events   chan LinkEvent
	data     chan []byte
	released chan struct{}

	// closed: our side cut the link. ended: that, or a transfer failed.
	closed, ended         chan struct{}
	closeOnce, failedOnce sync.Once
	last                  LinkEvent
}

func newUSBLink(pipes usbPipes, adb adbInterface) *usbLink {
	l := &usbLink{
		pipes: pipes, adb: adb,
		events: make(chan LinkEvent, 64), data: make(chan []byte, 64),
		released: make(chan struct{}), closed: make(chan struct{}), ended: make(chan struct{}),
	}
	var loops sync.WaitGroup
	loops.Go(l.read)
	loops.Go(l.write)
	go func() {
		loops.Wait()
		pipes.Close()
		close(l.released)
		if l.last.Closed != "" {
			select {
			case l.events <- l.last:
			case <-l.closed:
			}
		}
		close(l.events)
	}()
	return l
}

func (l *usbLink) Events() <-chan LinkEvent  { return l.events }
func (l *usbLink) Released() <-chan struct{} { return l.released }

func (l *usbLink) Close() {
	l.closeOnce.Do(func() { close(l.closed) })
	l.end(LinkEvent{})
}

func (l *usbLink) Write(ctx context.Context, p []byte) bool {
	select {
	case <-l.ended:
		return false
	default:
	}
	select {
	case l.data <- p:
		return true
	case <-l.ended:
	case <-ctx.Done():
	}
	return false
}

// end keeps the first reason: the other loop then only sees its transfers cancelled.
func (l *usbLink) end(why LinkEvent) {
	l.failedOnce.Do(func() {
		l.last = why
		close(l.ended)
		l.pipes.Abort()
	})
}

func transferFailed(action string, endpoint byte, err error) LinkEvent {
	reason := Failed
	if errors.Is(err, errDisconnected) {
		reason = Unplugged
	}
	return LinkEvent{Closed: reason, Error: fmt.Sprintf("USB %s on endpoint 0x%02x failed: %v", action, endpoint, err)}
}

func (l *usbLink) read() {
	for {
		p, err := l.pipes.Read()
		if err != nil {
			l.end(transferFailed("read", l.adb.in, err))
			return
		}
		if len(p) == 0 {
			continue
		}
		select {
		case l.events <- LinkEvent{Data: p}:
		case <-l.closed:
			return
		}
	}
}

func (l *usbLink) write() {
	var framer adbFramer
	for {
		var chunk []byte
		select {
		case <-l.ended:
			return
		case chunk = <-l.data:
		}
		packets, err := framer.push(chunk)
		if err != nil {
			l.end(LinkEvent{Closed: Failed, Error: fmt.Sprintf("bad data for USB endpoint 0x%02x: %v", l.adb.out, err)})
			return
		}
		for _, packet := range packets {
			for _, t := range usbTransfers(packet, l.adb.maxPacket) {
				if err := l.pipes.Write(t); err != nil {
					l.end(transferFailed(fmt.Sprintf("write of %d bytes", len(t)), l.adb.out, err))
					return
				}
			}
		}
	}
}
