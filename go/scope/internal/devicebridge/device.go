// SPDX-License-Identifier: Apache-2.0

// Package devicebridge lends phones on this computer's USB, its serial ports, browsers
// and shells to the fort, without libusb and without adb on this computer.
//
// One outbound WebSocket to Nexus registers the attached devices; Nexus leases
// them to VMs and jobs and opens byte streams over the same socket (tunnel.go).
// A container on this computer can use a phone over TCP once it is lent to local
// containers (local.go).
//
// Phones and serial ports have a switch each, and so has every device
// (switches.go). Off cuts what uses them at once, takes them out of the registration,
// so that Nexus revokes their leases, and is remembered. Without any of them and
// without a browser that is on there is no socket.
package devicebridge

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	adbKind = "adb"
	// SerialKind is a serial port. Nothing that is allowed for a phone counts for it.
	SerialKind = "serial"
	// BrowserKind is a browser on this computer: one of its own for agents, or a tab
	// that the user shares. Nothing that is allowed for another kind counts for it.
	BrowserKind = "browser"
	// ShellKind is a shell of this computer, in which agents run commands (shells.go).
	// Nothing that is allowed for another kind counts for it.
	ShellKind = "shell"
	// serialPrefix starts the LocalID of every serial port, and of nothing else;
	// browserPrefix that of every browser, and shellPrefix that of every shell.
	serialPrefix  = "serial:"
	browserPrefix = "browser:"
	shellPrefix   = "shell:"
)

// SerialLocalID is the LocalID of a serial port.
func SerialLocalID(id string) string { return serialPrefix + id }

// BrowserLocalID is the LocalID of a browser.
func BrowserLocalID(id string) string { return browserPrefix + id }

// ShellLocalID is the LocalID of a shell.
func ShellLocalID(id string) string { return shellPrefix + id }

// noun is what the user calls the device.
func noun(localID string) string {
	switch {
	case strings.HasPrefix(localID, serialPrefix):
		return "serial port"
	case strings.HasPrefix(localID, browserPrefix):
		return "browser"
	case strings.HasPrefix(localID, shellPrefix):
		return "shell"
	}
	return "phone"
}

// LocalDevice is a phone, serial port, browser or shell of this computer.
type LocalDevice struct {
	// LocalID is stable; Nexus echoes it in "registered".
	LocalID string `json:"local_id"`
	Kind    string `json:"kind"`
	Serial  string `json:"serial"`
	Label   string `json:"label"`
	// SessionOnly: Serial is made up and ends with this session, so nothing that
	// lasts longer may be stored under it.
	SessionOnly bool `json:"session_only,omitempty"`
	// Browser is what the user chose for an isolated browser. It is for the user only:
	// the fort doesn't get it.
	Browser *BrowserAccess `json:"browser,omitempty"`
	// PageTitle is that of a shared tab, if known. It is for the user only, like Browser.
	PageTitle string `json:"page_title,omitempty"`
	// PageOrigin is the website that goes with PageTitle, if it has one. Also for the user only.
	PageOrigin string `json:"page_origin,omitempty"`
	// Problem is why a shell can't be used; see ShellUnavailable. Also for the user only.
	Problem string `json:"problem,omitempty"`
}

// BrowserAccess is where an isolated browser may go, and for how long.
type BrowserAccess struct {
	Origins        []string `json:"origins"`
	AllowAnyOrigin bool     `json:"allow_any_origin"`
	// Term is "session", "until" or "until_revoked"; ExpiresAt goes with "until".
	Term      string    `json:"term"`
	ExpiresAt time.Time `json:"expires_at,omitzero"`
}

// CloseReason says in "stream_close" why a stream ended.
type CloseReason string

const (
	Unplugged CloseReason = "unplugged"
	Failed    CloseReason = "error"
	EOF       CloseReason = "eof"
	// Busy is a phone in use on the owner's computer.
	Busy CloseReason = "busy"
	// StaleBinding is a stream that isn't for the device's current lease.
	StaleBinding CloseReason = "stale_binding"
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

func busyTextFor(localID string, by Holder) string {
	what := noun(localID)
	switch {
	case by != (Holder{}):
		return fmt.Sprintf("%s (PID %d) is using this %s. Close it to share the %s.", by.Name, by.PID, what, what)
	case what == "phone":
		return busyText
	}
	return fmt.Sprintf("Another program is using this %s. Close it to share the %s.", what, what)
}

// Holder is the program that has a phone; the zero Holder is an unknown one.
type Holder struct {
	Name string
	PID  int
}

// heldError is an ErrHeld that knows the program.
type heldError struct {
	error
	by Holder
}

// HeldBy is an ErrHeld that says which program has the device, if that is known.
func HeldBy(by Holder) error {
	if by == (Holder{}) {
		return ErrHeld
	}
	return &heldError{ErrHeld, by}
}

func (e *heldError) Unwrap() error { return e.error }
func (e *heldError) Error() string {
	return fmt.Sprintf("%v: %s (PID %d)", e.error, e.by.Name, e.by.PID)
}

// openErrorText is for the phone's row. On Linux a refused permission almost
// always means that the udev rules for Android are missing.
func openErrorText(localID string, err error) string {
	switch {
	case errors.Is(err, ErrHeld):
		var by Holder
		if held, ok := errors.AsType[*heldError](err); ok {
			by = held.by
		}
		return busyTextFor(localID, by)
	case noun(localID) == "phone" && runtime.GOOS == "linux" && errors.Is(err, fs.ErrPermission):
		return "Can't open the phone: permission denied (Android udev rules missing?)"
	}
	return fmt.Sprintf("Can't open the %s: %v", noun(localID), err)
}

func linkErrorText(localID, text string) string {
	return "Lost the connection to the " + noun(localID) + ": " + text
}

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

// Transport is where devices come from: USB, serial ports, browsers, shells, or a fake in tests.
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

// withKind adds the devices of another kind, whose LocalIDs all start with prefix.
type withKind struct {
	Transport // the others
	prefix    string
	kind      Transport
}

func (w withKind) of(localID string) Transport {
	if strings.HasPrefix(localID, w.prefix) {
		return w.kind
	}
	return w.Transport
}

// List leaves out what can't be listed of this kind: phones don't wait for it.
func (w withKind) List() ([]LocalDevice, error) {
	others, err := w.Transport.List()
	these, kindErr := w.kind.List()
	if err != nil && !(errors.Is(err, ErrUnsupported) && kindErr == nil) {
		return nil, err
	}
	all := slices.Concat(others, these)
	slices.SortFunc(all, func(a, b LocalDevice) int { return strings.Compare(a.LocalID, b.LocalID) })
	return all, nil
}

func (w withKind) Open(ctx context.Context, id string) (Link, error) { return w.of(id).Open(ctx, id) }
func (w withKind) HeldByOther(id string) (by Holder, held, known bool) {
	return w.of(id).HeldByOther(id)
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
