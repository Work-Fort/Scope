// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
)

const prefsFile = "device-bridge.json"

// prefsVersion is the first version of the file in which everything is off until the user
// turns it on. In the files before it, what the user never chose was on.
const prefsVersion = 2

// switches are what the owner turned on; everything else is off. Each device has one, and
// so has each kind; while that is off, those of the devices are remembered.
type switches struct {
	phones, serial, browsers, shells bool
	// account is whom commands in shells run as, for all of them; "" until it is chosen.
	account string
	// shellFort is the fort that the user shared shells with (Options.FortID), and shellUsers
	// who may use each, by local ID. Nothing else lets anybody use a shell: see shells.go.
	shellFort  string
	shellUsers map[string][]Recipient
	// enabled has the devices that are turned on, by local ID; the value tells whether
	// that outlasts this session.
	enabled map[string]bool
}

func kindOf(localID string) string {
	switch {
	case strings.HasPrefix(localID, serialPrefix):
		return SerialKind
	case strings.HasPrefix(localID, browserPrefix):
		return BrowserKind
	case strings.HasPrefix(localID, shellPrefix):
		return ShellKind
	}
	return adbKind
}

func (w switches) kind(kind string) bool {
	switch kind {
	case adbKind:
		return w.phones
	case SerialKind:
		return w.serial
	case BrowserKind:
		return w.browsers
	case ShellKind:
		return w.shells && w.account != "" && w.shellFort != ""
	}
	return false
}

func (w switches) device(localID string) bool {
	_, on := w.enabled[localID]
	return on
}

func (w switches) shares(localID string) bool { return w.kind(kindOf(localID)) && w.device(localID) }

// shareBrowser turns on one browser, and no other: those that were on before all browsers
// were turned off stay off.
func (w *switches) shareBrowser(localID string, lasting bool) {
	if !w.browsers {
		maps.DeleteFunc(w.enabled, func(id string, _ bool) bool { return kindOf(id) == BrowserKind })
	}
	w.browsers = true
	w.enabled[localID] = lasting
}

// prefs is the file. Enabled is for versions that had only this switch, for everything:
// they must not share what nobody turned on, so it is always off.
type prefs struct {
	Version  int  `json:"version"`
	Enabled  bool `json:"enabled"`
	Phones   bool `json:"phones_enabled"`
	Serial   bool `json:"serial_enabled"`
	Browsers bool `json:"browsers_enabled"`
	// Shells and Account are missing in the files of earlier versions: off.
	Shells     bool                   `json:"shells_enabled"`
	Account    string                 `json:"shell_account,omitempty"`
	ShellFort  string                 `json:"shell_fort,omitempty"`
	ShellUsers map[string][]Recipient `json:"shell_recipients,omitempty"`
	Devices    []string               `json:"enabled_devices,omitempty"`
}

// readSwitches has everything off without a readable file of this version: an earlier one
// doesn't say what the user chose.
func readSwitches(dir string) switches {
	w := switches{enabled: map[string]bool{}, shellUsers: map[string][]Recipient{}}
	data, err := os.ReadFile(filepath.Join(dir, prefsFile))
	if err != nil {
		return w
	}
	var p prefs
	if json.Unmarshal(data, &p) != nil || p.Version != prefsVersion {
		return w
	}
	w.phones, w.serial, w.browsers = p.Phones, p.Serial, p.Browsers
	if slices.Contains(shellAccounts, p.Account) {
		w.shells, w.account = p.Shells, p.Account
	}
	w.shellFort = p.ShellFort
	maps.Copy(w.shellUsers, p.ShellUsers)
	for _, id := range p.Devices {
		w.enabled[id] = true
	}
	return w
}

func writeSwitches(dir string, w switches) error {
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("create %s: %w", dir, err)
	}
	p := prefs{Version: prefsVersion, Phones: w.phones, Serial: w.serial, Browsers: w.browsers, Shells: w.shells, Account: w.account,
		ShellFort: w.shellFort, ShellUsers: w.shellUsers}
	for _, id := range slices.Sorted(maps.Keys(w.enabled)) {
		if w.enabled[id] {
			p.Devices = append(p.Devices, id)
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
	switch run := s.pauses == 0 && slices.ContainsFunc(s.attached, s.switches.shares); {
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

// attach is told which devices are there: the tunnel is up only while one of them is shared.
func (s *shared) attach(devices []LocalDevice) {
	var ids []string
	for _, d := range devices {
		if d.usable() {
			ids = append(ids, d.LocalID)
		}
	}
	s.mu.Lock()
	same := slices.Equal(s.attached, ids)
	s.mu.Unlock()
	if !same {
		s.update(func() { s.attached = ids })
	}
}

// set turns something on or off and remembers it. Off cuts first, also when the choice
// can't be saved, which the error then says.
func (b *Bridge) set(on bool, edit func(*switches)) (Status, error) {
	b.saving.Lock()
	defer b.saving.Unlock()
	b.shared.mu.Lock()
	want := b.shared.switches
	b.shared.mu.Unlock()
	want.enabled, want.shellUsers = maps.Clone(want.enabled), maps.Clone(want.shellUsers)
	edit(&want)
	apply := func() {
		moved := false
		b.shared.update(func() {
			moved = b.shared.switches.account != want.account
			b.shared.switches = want
			if moved {
				b.shared.endShellsLocked()
			}
		})
		if moved && b.shells != nil {
			b.shells.SetAccount(want.account)
		}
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

// SetEnabled turns phones and serial ports on or off together. The switches of the
// devices stay as they are.
func (b *Bridge) SetEnabled(on bool) (Status, error) {
	if on && b.shellsOnly {
		return b.Status(), ErrUnsupported
	}
	return b.set(on, func(w *switches) { w.phones, w.serial = on, on })
}

// StopSharing turns off everything and forgets which devices were on, and who could use the
// shells. The account of the shells stays, as it is this computer's and not a fort's.
func (b *Bridge) StopSharing() error {
	_, err := b.set(false, func(w *switches) {
		*w = switches{account: w.account, enabled: map[string]bool{}, shellUsers: map[string][]Recipient{}}
	})
	return err
}

// Shares tells whether phones, serial ports, shells or a browser that is there are on: then
// the fort for them has been chosen.
func (b *Bridge) Shares() bool {
	b.shared.mu.Lock()
	w := b.shared.switches // its map is replaced, never changed
	b.shared.mu.Unlock()
	if w.phones || w.serial || w.shells {
		return true
	}
	if b.browsers == nil {
		return false
	}
	devices, _ := b.browsers.List()
	return slices.ContainsFunc(devices, func(d LocalDevice) bool { return w.shares(d.LocalID) })
}

// SetKindEnabled turns all phones ("adb"), serial ports ("serial"), browsers ("browser") or
// shells ("shell") on or off. The switches of the devices stay as they are. Shells only go off
// here: ShareShells turns them on.
func (b *Bridge) SetKindEnabled(kind string, on bool) (Status, error) {
	if kind == ShellKind {
		if on {
			return b.Status(), ErrOwnWindow
		}
		return b.set(false, func(w *switches) { w.shells = false })
	}
	if on && b.shellsOnly {
		return b.Status(), ErrUnsupported
	}
	var of func(*switches) *bool
	switch kind {
	case adbKind:
		of = func(w *switches) *bool { return &w.phones }
	case SerialKind:
		of = func(w *switches) *bool { return &w.serial }
	case BrowserKind:
		of = func(w *switches) *bool { return &w.browsers }
	default:
		return b.Status(), fmt.Errorf("no switch for devices of kind %q", kind)
	}
	return b.set(on, func(w *switches) { *of(w) = on })
}

// ShareBrowser turns on a browser that the user just made or shared, which may not be
// listed yet. lasting is false for one that ends with this session.
func (b *Bridge) ShareBrowser(localID string, lasting bool) error {
	_, err := b.set(true, func(w *switches) { w.shareBrowser(localID, lasting) })
	return err
}

// SetDeviceEnabled turns one device on or off. A phone, serial port or shell is shared only
// while its kind is on too; a browser turns on its kind. Who may use the device stays as it is in
// the fort. A shell only goes off here: ShareShell turns it on.
func (b *Bridge) SetDeviceEnabled(localID string, on bool) (Status, error) {
	if on && kindOf(localID) == ShellKind {
		return b.Status(), ErrOwnWindow
	}
	s := b.Status()
	i := slices.IndexFunc(s.Devices, func(d DeviceStatus) bool { return d.LocalID == localID })
	if i < 0 {
		return s, ErrNotAttached
	}
	lasting := !s.Devices[i].SessionOnly
	return b.set(on, func(w *switches) {
		switch {
		case !on:
			delete(w.enabled, localID)
		case kindOf(localID) == BrowserKind:
			w.shareBrowser(localID, lasting)
		default:
			w.enabled[localID] = lasting
		}
	})
}

// Move closes the connection to the fort, runs f, which may choose another fort, and
// connects again to what is the fort then. Shells don't come along.
func (b *Bridge) Move(f func() error) error {
	b.shared.update(func() { b.shared.pauses++ })
	defer b.shared.update(func() { b.shared.pauses-- })
	err := f()
	b.CheckShellFort()
	return err
}
