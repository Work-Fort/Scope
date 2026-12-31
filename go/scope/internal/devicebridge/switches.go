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
	"slices"
	"strings"
)

const prefsFile = "device-bridge.json"

// switches are what the owner turned off. Phones and serial ports have a switch for
// their kind and one for each device, which is remembered while the kind is off.
// Browsers have neither: each is there because the owner made or shared it.
type switches struct {
	phones, serial bool
	// off has the devices that are turned off, by local ID; the value tells whether
	// that outlasts this session.
	off map[string]bool
}

func kindOf(localID string) string {
	switch {
	case strings.HasPrefix(localID, serialPrefix):
		return SerialKind
	case strings.HasPrefix(localID, browserPrefix):
		return BrowserKind
	}
	return adbKind
}

func (w switches) kind(kind string) bool {
	switch kind {
	case adbKind:
		return w.phones
	case SerialKind:
		return w.serial
	}
	return true
}

func (w switches) device(localID string) bool {
	_, off := w.off[localID]
	return !off
}

func (w switches) shares(localID string) bool { return w.kind(kindOf(localID)) && w.device(localID) }

// prefs is the file. Enabled was the only switch once, for all devices: without the
// others it counts for both kinds, and an older version that reads the file must not
// share what is off.
type prefs struct {
	Enabled  *bool    `json:"enabled"`
	Phones   *bool    `json:"phones_enabled"`
	Serial   *bool    `json:"serial_enabled"`
	Disabled []string `json:"disabled_devices,omitempty"`
}

// readSwitches has everything on without a readable file: the bridge is on by default.
func readSwitches(dir string) switches {
	w := switches{phones: true, serial: true, off: map[string]bool{}}
	data, err := os.ReadFile(filepath.Join(dir, prefsFile))
	if err != nil {
		return w
	}
	var p prefs
	if json.Unmarshal(data, &p) != nil {
		return w
	}
	or := func(b *bool, otherwise bool) bool {
		if b == nil {
			return otherwise
		}
		return *b
	}
	legacy := or(p.Enabled, true)
	w.phones, w.serial = or(p.Phones, legacy), or(p.Serial, legacy)
	for _, id := range p.Disabled {
		w.off[id] = true
	}
	return w
}

func writeSwitches(dir string, w switches) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("create %s: %w", dir, err)
	}
	all := w.phones && w.serial
	p := prefs{Enabled: &all, Phones: &w.phones, Serial: &w.serial}
	for _, id := range slices.Sorted(maps.Keys(w.off)) {
		if w.off[id] {
			p.Disabled = append(p.Disabled, id)
		}
	}
	path := filepath.Join(dir, prefsFile)
	data, err := json.MarshalIndent(p, "", "  ")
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

// switched lists nothing while its kind is off, so that nobody looks at USB then.
type switched struct {
	Transport
	on func() bool
}

func (t switched) List() ([]LocalDevice, error) {
	if !t.on() {
		return nil, nil
	}
	return t.Transport.List()
}

// over is a context that has ended.
var over = func() context.Context {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	return ctx
}()

// gate is one time that a device or kind is on. It ends the moment that is turned off,
// also when it is turned on again at once, and cuts what depends on it.
type gate struct {
	ctx context.Context
	end context.CancelFunc
}

// gateLocked runs with s.mu held.
func (s *shared) gateLocked(localID string) context.Context {
	if !s.switches.shares(localID) {
		return over
	}
	g, ok := s.gates[localID]
	if !ok {
		g.ctx, g.end = context.WithCancel(context.Background())
		s.gates[localID] = g
	}
	return g.ctx
}

// gate is over while the device is not shared.
func (s *shared) gate(localID string) context.Context {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.gateLocked(localID)
}

// phonesOn is over while phones are off. changed is as for enabled.
func (s *shared) phonesOn() (on context.Context, changed <-chan struct{}) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.switches.phones {
		return over, s.changed
	}
	if s.phones.ctx == nil {
		s.phones.ctx, s.phones.end = context.WithCancel(context.Background())
	}
	return s.phones.ctx, s.changed
}

func (s *shared) kindOn(kind string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.switches.kind(kind)
}

// update changes the switches or what else the tunnel depends on. It cuts at once, and
// announces that afterwards: change may wait for an announcement in progress.
func (s *shared) update(f func()) {
	s.mu.Lock()
	f()
	for id, g := range s.gates {
		if !s.switches.shares(id) {
			g.end()
			delete(s.gates, id)
		}
	}
	if !s.switches.phones && s.phones.end != nil {
		s.phones.end()
		s.phones = gate{}
	}
	switch run := s.pauses == 0 && (s.switches.phones || s.switches.serial || s.browsers); {
	case !run:
		s.off()
	case s.on.Err() != nil:
		s.on, s.off = context.WithCancel(context.Background())
	}
	close(s.changed)
	s.changed = make(chan struct{})
	s.mu.Unlock()
	s.change(func(*Status) {})
}

// lookForBrowsers keeps the tunnel up for browsers alone, and only while there are any.
func (b *Bridge) lookForBrowsers() {
	if b.browsers == nil {
		return
	}
	devices, err := b.browsers.List()
	if err != nil {
		return
	}
	b.shared.mu.Lock()
	same := b.shared.browsers == (len(devices) > 0)
	b.shared.mu.Unlock()
	if !same {
		b.shared.update(func() { b.shared.browsers = len(devices) > 0 })
	}
}

// set turns something on or off and remembers it. Off cuts first, also when the choice
// can't be saved, which the error then says.
func (b *Bridge) set(on bool, edit func(*switches)) (Status, error) {
	b.saving.Lock()
	defer b.saving.Unlock()
	b.lookForBrowsers()
	b.shared.mu.Lock()
	want := b.shared.switches
	b.shared.mu.Unlock()
	want.off = maps.Clone(want.off)
	edit(&want)
	apply := func() {
		b.shared.update(func() { b.shared.switches = want })
		b.Rescan() // the session tells Nexus
	}
	if !on {
		apply()
	}
	if err := writeSwitches(b.dir, want); err != nil {
		return b.Status(), err
	}
	if on {
		apply()
	}
	return b.Status(), nil
}

// SetEnabled turns phones and serial ports on or off together.
func (b *Bridge) SetEnabled(on bool) (Status, error) {
	return b.set(on, func(w *switches) { w.phones, w.serial = on, on })
}

// SetKindEnabled turns all phones ("adb") or all serial ports ("serial") on or off. The
// switches of the devices stay as they are.
func (b *Bridge) SetKindEnabled(kind string, on bool) (Status, error) {
	if kind != adbKind && kind != SerialKind {
		return b.Status(), fmt.Errorf("no switch for devices of kind %q", kind)
	}
	return b.set(on, func(w *switches) {
		if kind == adbKind {
			w.phones = on
		} else {
			w.serial = on
		}
	})
}

// SetDeviceEnabled turns one phone or serial port on or off. Who may use it stays as it
// is in the fort.
func (b *Bridge) SetDeviceEnabled(localID string, on bool) (Status, error) {
	s := b.Status()
	i := slices.IndexFunc(s.Devices, func(d DeviceStatus) bool { return d.LocalID == localID })
	switch {
	case kindOf(localID) == BrowserKind:
		return s, errors.New("browsers have no switch")
	case i < 0:
		return s, ErrNotAttached
	}
	lasting := !s.Devices[i].SessionOnly
	return b.set(on, func(w *switches) {
		if on {
			delete(w.off, localID)
		} else {
			w.off[localID] = lasting
		}
	})
}

// Move closes the connection to the fort, runs f, which may choose another fort, and
// connects again to what is the fort then.
func (b *Bridge) Move(f func() error) error {
	b.shared.update(func() { b.shared.pauses++ })
	defer b.shared.update(func() { b.shared.pauses-- })
	return f()
}
