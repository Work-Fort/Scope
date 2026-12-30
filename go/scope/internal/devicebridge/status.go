// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// StatusEvent carries a Status to the page whenever it changes.
const StatusEvent = "workfort://device-bridge-status"

const prefsFile = "device-bridge.json"

// Lease is Nexus's lease on a device, or the owner's loan of a phone to local containers.
type Lease struct {
	LeaseID  string  `json:"lease_id"`
	Lessee   string  `json:"lessee"`
	VMID     *string `json:"vm_id,omitempty"`
	JobID    *string `json:"job_id,omitempty"`
	LeasedAt *string `json:"leased_at,omitempty"`
	// ExpiresAt is when the lease ends by itself (RFC 3339).
	ExpiresAt *string `json:"expires_at,omitempty"`
	// LentBy is the phone's owner; absent when the lessee leased it.
	LentBy *string `json:"lent_by,omitempty"`
	// UntilRevoked: it has no end of its own. With neither this nor ExpiresAt the end
	// is unknown.
	UntilRevoked bool `json:"until_revoked,omitempty"`
	// Local: lent to containers on this computer (local.go). Nexus doesn't know it.
	Local bool `json:"local,omitempty"`
}

func newLease(l wire.DeviceLease) *Lease {
	optional := func(s string) *string {
		if s == "" {
			return nil
		}
		return &s
	}
	return &Lease{
		LeaseID: l.LeaseID, Lessee: l.Lessee, VMID: optional(l.VMID), JobID: optional(l.JobID), LeasedAt: optional(l.LeasedAt),
		ExpiresAt: optional(l.ExpiresAt), LentBy: optional(l.LentBy), UntilRevoked: l.UntilRevoked,
	}
}

// EndsAt is false for a lease without a known end.
func (l *Lease) EndsAt() (time.Time, bool) {
	if l.ExpiresAt == nil {
		return time.Time{}, false
	}
	t, err := time.Parse(time.RFC3339, *l.ExpiresAt)
	return t, err == nil
}

// DeviceStatus is one attached phone as Settings shows it.
type DeviceStatus struct {
	LocalDevice
	// DeviceID is Nexus's ID, once registered.
	DeviceID *string `json:"device_id"`
	Lease    *Lease  `json:"lease"`
	// Streaming: the tunnel or the local bridge uses the phone. Kept by shared.
	Streaming bool `json:"streaming"`
	// LastError is why the phone last could not be used, until it answers again,
	// is unplugged, or the bridge is turned off. Kept by shared, as is Busy.
	LastError *string `json:"last_error"`
	// Busy: another program on this computer has the phone.
	Busy bool `json:"busy"`
	// tunneled: a stream of the tunnel has the phone.
	tunneled bool
}

type ConnectionState string

const (
	Disabled   ConnectionState = "disabled"
	NoSession  ConnectionState = "no_session"
	NoNexus    ConnectionState = "no_nexus"
	Connecting ConnectionState = "connecting"
	Connected  ConnectionState = "connected"
	// Offline: the last attempt failed; it is tried again.
	Offline ConnectionState = "offline"
)

// Status is what get_device_bridge_status and StatusEvent carry. Values handed
// out are never changed afterwards.
type Status struct {
	// Fort is the one that the phones are shared with, and FortName what the user calls
	// it. The app may show another one.
	Fort       string          `json:"fort,omitempty"`
	FortName   string          `json:"fort_name,omitempty"`
	Enabled    bool            `json:"enabled"`
	Connection ConnectionState `json:"connection"`
	Error      *string         `json:"error"`
	Devices    []DeviceStatus  `json:"devices"`
	// LocalListen is the address of the local TCP bridge, while it listens.
	LocalListen *string `json:"local_listen"`
}

// EndText is a time for the tray, with the day when it isn't today.
func EndText(end, now time.Time, twelveHour bool) string {
	layout := "15:04"
	if twelveHour {
		layout = "3:04 PM"
	}
	if end.Format(time.DateOnly) != now.Format(time.DateOnly) {
		layout = "Mon 2 Jan, " + layout
	}
	return end.Format(layout)
}

// TrayPhoneLabel is a phone's line in the tray menu, such as "Pixel 5: lent to
// scope-lead until 14:30". end is EndText of its lease, or empty.
func TrayPhoneLabel(d DeviceStatus, end string) string {
	state := "not shared"
	switch {
	case d.Lease != nil:
		verb, by := "leased", " by "
		if d.Lease.LentBy != nil || d.Lease.Local {
			verb, by = "lent", " to "
		}
		state = verb
		if d.Lease.Lessee != "" {
			state += by + d.Lease.Lessee
		}
		if end != "" {
			state += " until " + end
		}
	case d.Streaming:
		state = "in use"
	case d.DeviceID != nil:
		state = "not lent"
	}
	return d.Label + ": " + state
}

// TraySummary is the tray menu's line while it lists no phones.
func TraySummary(s Status) string {
	if s.Enabled {
		return "Device bridge: no phone attached"
	}
	return "Device bridge: off"
}

// phoneError is why a phone can't be used.
type phoneError struct {
	text string
	// busy: another program has the phone.
	busy bool
}

// shared is the status, the kill switch and the announcement of changes.
type shared struct {
	// order keeps announcements in the order of the changes.
	order  sync.Mutex
	notify func(Status)

	mu     sync.Mutex
	status Status
	// errors by local ID: the status's list is rebuilt on every poll.
	errors map[string]phoneError
	// local counts the local bridge's streams by local ID, for the same reason. An
	// old stream may still be ending when the next one starts.
	local map[string]int
	// loans to local containers, by local ID.
	loans map[string]*localLoan
	// on ends the moment the switch is turned off, also when it is turned on
	// again at once. changed is closed on every change of the switch.
	on      context.Context
	off     context.CancelFunc
	changed chan struct{}
}

func newShared(enabled bool, notify func(Status)) *shared {
	s := &shared{notify: notify, errors: map[string]phoneError{}, local: map[string]int{}, loans: map[string]*localLoan{}, changed: make(chan struct{})}
	s.status = Status{Enabled: enabled, Connection: Connecting, Devices: []DeviceStatus{}}
	s.on, s.off = context.WithCancel(context.Background())
	if !enabled {
		s.status.Connection = Disabled
		s.off()
	}
	return s
}

func (s *shared) snapshot() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.status
}

// enabled returns the context of this "on", and a channel for the next change.
func (s *shared) enabled() (on context.Context, changed <-chan struct{}) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.on, s.changed
}

func (s *shared) setEnabled(enabled bool) {
	if !enabled {
		// Cut first: change may wait for an announcement in progress.
		s.mu.Lock()
		s.off()
		s.mu.Unlock()
	}
	s.change(func(st *Status) {
		if enabled == st.Enabled {
			return
		}
		st.Enabled = enabled
		if enabled {
			s.on, s.off = context.WithCancel(context.Background())
			st.Connection = Connecting
		} else {
			s.off()
		}
		close(s.changed)
		s.changed = make(chan struct{})
	})
}

func (s *shared) setError(id, text string) {
	s.change(func(*Status) { s.errors[id] = phoneError{text: text} })
}

func (s *shared) setOpenError(id string, err error) {
	s.change(func(*Status) { s.errors[id] = phoneError{openErrorText(id, err), errors.Is(err, ErrHeld)} })
}

// clearError runs for every chunk from a phone, so it checks cheaply first.
func (s *shared) clearError(id string) {
	s.mu.Lock()
	_, ok := s.errors[id]
	s.mu.Unlock()
	if ok {
		s.change(func(*Status) { delete(s.errors, id) })
	}
}

// setHeld leaves other errors alone when the phone is not held.
func (s *shared) setHeld(id string, by Holder, held bool) {
	s.change(func(*Status) {
		if held {
			s.errors[id] = phoneError{busyTextFor(id, by), true}
		} else if s.errors[id].busy {
			delete(s.errors, id)
		}
	})
}

// addLocal counts a stream of the local bridge (1), or its end (-1).
func (s *shared) addLocal(id string, n int) {
	s.change(func(*Status) {
		if s.local[id] += n; s.local[id] == 0 {
			delete(s.local, id)
		}
	})
}

// change applies f and announces the status if it is different then. f may
// replace fields but not write through them, as older copies are out there.
func (s *shared) change(f func(*Status)) {
	s.order.Lock()
	defer s.order.Unlock()
	s.mu.Lock()
	before := s.status
	s.status.Devices = slices.Clone(before.Devices)
	f(&s.status)
	s.settle()
	after := s.status
	s.mu.Unlock()
	if !reflect.DeepEqual(before, after) && s.notify != nil {
		s.notify(after)
	}
}

// settle runs after every change, because work that hasn't seen the switch yet
// still writes its status: while off, nothing is connected, leased or streaming.
func (s *shared) settle() {
	st := &s.status
	if st.Devices == nil {
		st.Devices = []DeviceStatus{}
	}
	if !st.Enabled {
		clear(s.errors)
		st.Connection, st.Error = Disabled, nil
	}
	attached := map[string]bool{}
	for i := range st.Devices {
		d := &st.Devices[i]
		attached[d.LocalID] = true
		if !st.Enabled {
			d.DeviceID, d.Lease, d.tunneled = nil, nil, false
		}
		d.Streaming = d.tunneled || st.Enabled && s.local[d.LocalID] > 0
		d.LastError, d.Busy = nil, false
		if e, ok := s.errors[d.LocalID]; ok {
			d.LastError, d.Busy = &e.text, e.busy
		}
		if d.Lease != nil && d.Lease.Local {
			d.Lease = nil // from the last time; set again below
		}
		if loan := s.loans[d.LocalID]; loan != nil {
			if d.Lease == nil && st.Enabled {
				d.Lease = loan.lease
			} else { // the fort has it now, or nobody
				s.endLoan(d.LocalID)
			}
		}
	}
	for id := range s.loans {
		if !attached[id] {
			s.endLoan(id)
		}
	}
	maps.DeleteFunc(s.errors, func(id string, _ phoneError) bool { return !attached[id] })
}

// readEnabled is true without a readable file: the bridge is on by default.
func readEnabled(dir string) bool {
	data, err := os.ReadFile(filepath.Join(dir, prefsFile))
	if err != nil {
		return true
	}
	prefs := struct {
		Enabled bool `json:"enabled"`
	}{true}
	return json.Unmarshal(data, &prefs) != nil || prefs.Enabled
}

func writeEnabled(dir string, enabled bool) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("create %s: %w", dir, err)
	}
	path := filepath.Join(dir, prefsFile)
	data, err := json.MarshalIndent(map[string]bool{"enabled": enabled}, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(path+".tmp", data, 0o644); err != nil {
		return fmt.Errorf("write %s: %w", path+".tmp", err)
	}
	if err := os.Rename(path+".tmp", path); err != nil {
		return fmt.Errorf("replace %s: %w", path, err)
	}
	return nil
}
