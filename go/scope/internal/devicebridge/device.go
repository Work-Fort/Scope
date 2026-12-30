// SPDX-License-Identifier: Apache-2.0

// Package devicebridge lends phones on this computer's USB to the fort, without
// libusb and without adb on this computer.
//
// One outbound WebSocket to Nexus registers the attached phones; Nexus leases
// them to VMs and jobs and opens byte streams over the same socket (tunnel.go).
// A container on this computer can use the same bytes over TCP (local.go).
//
// Turning the bridge off is the kill switch: it closes the socket, so that Nexus
// revokes every lease, lets go of USB at once, and is remembered.
package devicebridge

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"runtime"
	"sync"
	"time"
)

const adbKind = "adb"

// LocalDevice is a phone attached to this computer.
type LocalDevice struct {
	// LocalID is stable; Nexus echoes it in "registered".
	LocalID string `json:"local_id"`
	Kind    string `json:"kind"`
	Serial  string `json:"serial"`
	Label   string `json:"label"`
}

// CloseReason says in "stream_close" why a stream ended.
type CloseReason string

const (
	Unplugged CloseReason = "unplugged"
	Failed    CloseReason = "error"
	EOF       CloseReason = "eof"
	// Busy is a phone in use on the owner's computer.
	Busy CloseReason = "busy"
)

var (
	ErrNotAttached = errors.New("device is not attached")
	// ErrInUse is a phone that one of our own streams has.
	ErrInUse = errors.New("device already has an active stream")
	// ErrHeld is a phone that another program has.
	ErrHeld = errors.New("another program holds the device")
	// ErrUnsupported is a system where the bridge can't reach USB.
	ErrUnsupported = errors.New("sharing a phone over USB is not available in this version of the app on this system")

	errOpenTimeout = errors.New("opening the USB device timed out")
)

func openCloseReason(err error) CloseReason {
	switch {
	case errors.Is(err, ErrNotAttached):
		return Unplugged
	case errors.Is(err, ErrHeld), errors.Is(err, ErrInUse):
		return Busy
	}
	return Failed
}

const busyText = "Another program is using this phone (for example adb on this computer). Close it to share the phone."

// Holder is the program that has a phone; the zero Holder is an unknown one.
type Holder struct {
	Name string
	PID  int
}

func (h Holder) busyText() string {
	if h == (Holder{}) {
		return busyText
	}
	return fmt.Sprintf("%s (PID %d) is using this phone. Close it to share the phone.", h.Name, h.PID)
}

// heldError is an ErrHeld that knows the program.
type heldError struct {
	error
	by Holder
}

func (e *heldError) Unwrap() error { return e.error }
func (e *heldError) Error() string {
	return fmt.Sprintf("%v: %s (PID %d)", e.error, e.by.Name, e.by.PID)
}

// openErrorText is for the phone's row. On Linux a refused permission almost
// always means that the udev rules for Android are missing.
func openErrorText(err error) string {
	switch {
	case errors.Is(err, ErrHeld):
		var by Holder
		if held, ok := errors.AsType[*heldError](err); ok {
			by = held.by
		}
		return by.busyText()
	case runtime.GOOS == "linux" && errors.Is(err, fs.ErrPermission):
		return "Can't open the phone: permission denied (Android udev rules missing?)"
	}
	return fmt.Sprintf("Can't open the phone: %v", err)
}

func linkErrorText(text string) string { return "Lost the connection to the phone: " + text }

// LinkEvent is bytes from the phone or, as the last one, the end of the link.
type LinkEvent struct {
	Data []byte
	// Closed is the reason of the end; Error the transfer that failed, if one did.
	Closed CloseReason
	Error  string
}

// Link is the only open byte stream to a phone.
type Link interface {
	// Events is closed after the last event.
	Events() <-chan LinkEvent
	// Write returns false when the link has ended or ctx is done.
	Write(ctx context.Context, p []byte) bool
	// Close cuts the link and does not wait. It may be called more than once.
	Close()
	// Released is closed once the phone is free again.
	Released() <-chan struct{}
}

// Transport is where phones come from: USB, or a fake in tests.
type Transport interface {
	// List returns the attached phones, sorted by LocalID.
	List() ([]LocalDevice, error)
	// Open claims a phone for a fresh session.
	Open(ctx context.Context, localID string) (Link, error)
	// HeldByOther tells whether another program has the phone, without claiming
	// it; known is false where that can't be told. by is the program, if held and
	// it can be found.
	HeldByOther(localID string) (by Holder, held, known bool)
}

// releaseGrace is how long after our last link a phone may still look claimed.
const releaseGrace = 3 * time.Second

// claim is a phone that is ours until free is closed.
type claim struct {
	// ending: nobody uses it anymore, USB is only letting go.
	ending bool
	free   chan struct{}
}

// exclusive allows one link per phone across the tunnel and the local bridge.
type exclusive struct {
	Transport
	mu       sync.Mutex
	claims   map[string]*claim
	released map[string]time.Time
}

func newExclusive(t Transport) *exclusive {
	return &exclusive{Transport: t, claims: map[string]*claim{}, released: map[string]time.Time{}}
}

func (e *exclusive) end(c *claim) {
	e.mu.Lock()
	c.ending = true
	e.mu.Unlock()
}

func (e *exclusive) release(id string, c *claim) {
	e.mu.Lock()
	delete(e.claims, id)
	e.released[id] = time.Now()
	e.mu.Unlock()
	close(c.free)
}

func (e *exclusive) claim(ctx context.Context, id string) (*claim, error) {
	for {
		e.mu.Lock()
		old := e.claims[id]
		if old == nil {
			c := &claim{free: make(chan struct{})}
			e.claims[id] = c
			e.mu.Unlock()
			return c, nil
		}
		ending := old.ending
		e.mu.Unlock()
		if !ending {
			return nil, ErrInUse
		}
		// Claiming now would find our own old claim and blame another program.
		select {
		case <-old.free:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// Open returns when ctx is done even if the system call behind it hangs; the
// phone stays ours until that call is back.
func (e *exclusive) Open(ctx context.Context, id string) (Link, error) {
	c, err := e.claim(ctx, id)
	if err != nil {
		return nil, err
	}
	type result struct {
		link Link
		err  error
	}
	opened := make(chan result, 1)
	go func() {
		link, err := e.Transport.Open(ctx, id)
		opened <- result{link, err}
	}()
	finish := func(r result) (Link, error) {
		if r.err != nil {
			e.release(id, c)
			return nil, r.err
		}
		go func() {
			<-r.link.Released()
			e.release(id, c)
		}()
		return &exclusiveLink{Link: r.link, end: func() { e.end(c) }}, nil
	}
	select {
	case r := <-opened:
		return finish(r)
	case <-ctx.Done():
		e.end(c)
		go func() {
			if link, err := finish(<-opened); err == nil {
				link.Close()
			}
		}()
		return nil, ctx.Err()
	}
}

type exclusiveLink struct {
	Link
	end func()
}

func (l *exclusiveLink) Close() {
	l.end()
	l.Link.Close()
}

func (e *exclusive) ours(id string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	at, ok := e.released[id]
	return e.claims[id] != nil || ok && time.Since(at) < releaseGrace
}

// HeldByOther checks for our own claim, which looks the same from outside, on
// both sides, as a link may open or end during the check.
func (e *exclusive) HeldByOther(id string) (by Holder, held, known bool) {
	if e.ours(id) {
		return Holder{}, false, false
	}
	by, held, known = e.Transport.HeldByOther(id)
	if e.ours(id) {
		return Holder{}, false, false
	}
	return by, held, known
}

// openDevice gives up after timeout.
func openDevice(ctx context.Context, t Transport, id string, timeout time.Duration) (Link, error) {
	limited, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	link, err := t.Open(limited, id)
	if err != nil && ctx.Err() == nil && limited.Err() != nil {
		return nil, errOpenTimeout
	}
	return link, err
}
