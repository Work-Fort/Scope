// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
)

func shell(dialect string) LocalDevice {
	return LocalDevice{LocalID: ShellLocalID(dialect), Kind: ShellKind, Serial: "pc:" + dialect, Label: dialect}
}

// fakeShells notes the accounts that it got.
type fakeShells struct {
	*fakeTransport
	state    ShellState
	accounts []string
}

func (f *fakeShells) SetAccount(a string) { f.set(func() { f.accounts = append(f.accounts, a) }) }

func (f *fakeShells) State() (s ShellState) {
	f.set(func() { s = f.state })
	return s
}
func (f *fakeShells) Check(context.Context) ShellState { return f.State() }

// allow is for a user whose separate account is set up, or not.
func allow(accounts ...string) ShellState {
	s := ShellState{Allowed: accounts, Separate: "not_set_up", Approver: "yes"}
	if accounts[0] != ShellOwn {
		s.Default = accounts[0]
	}
	return s
}

func runShells(t *testing.T, dir string, state ShellState, devices ...LocalDevice) (*kinds, *fakeShells) {
	f := &fakeShells{fakeTransport: newFake(devices...), state: state}
	return runKinds(t, dir, func(o *Options) { o.Shells, o.FortID = f, func() string { return home } }, []LocalDevice{pixel("A")}, nil, nil), f
}

const home = "home https://home.example"

// shellsOn is the user's "Save" in the app's own window, and shellOn their "Add" there.
func (k *kinds) shellsOn(account string) Status {
	k.t.Helper()
	s, err := k.bridge.ShareShells(k.t.Context(), home, account)
	if err != nil {
		k.t.Fatal(err)
	}
	return s
}

func (k *kinds) shellOn(d LocalDevice, who ...Recipient) Status {
	k.t.Helper()
	if who == nil {
		who = []Recipient{{"agent", "scope-dev"}}
	}
	s, err := k.bridge.ShareShell(home, d.LocalID, who)
	if err != nil {
		k.t.Fatal(err)
	}
	return s
}

// sharedShells are on, for scope-dev.
func sharedShells(account string, devices ...LocalDevice) switches {
	w := switches{shells: true, account: account, shellFort: home, enabled: map[string]bool{}, shellUsers: map[string][]Recipient{}}
	for _, d := range devices {
		w.enabled[d.LocalID], w.shellUsers[d.LocalID] = true, []Recipient{{"agent", "scope-dev"}}
	}
	return w
}

func TestShellLeaseTargetAndRevoke(t *testing.T) {
	powershell, ubuntu, arch := shell("powershell"), shell("wsl:Ubuntu"), shell("wsl:Arch")

	t.Run("off until the user turns it on", func(t *testing.T) {
		for name, file := range map[string]string{
			"no file":            "",
			"version 1":          `{"enabled":true,"phones_enabled":true}`,
			"before shells":      `{"version":2,"phones_enabled":false,"serial_enabled":false,"browsers_enabled":true,"enabled_devices":["shell:powershell"]}`,
			"no fort":            `{"version":2,"shells_enabled":true,"shell_account":"separate","enabled_devices":["shell:powershell"]}`,
			"another fort":       `{"version":2,"shells_enabled":true,"shell_account":"separate","shell_fort":"home https://other.example","enabled_devices":["shell:powershell"],"shell_recipients":{"shell:powershell":[{"kind":"agent","id":"scope-dev"}]}}`,
			"no account":         `{"version":2,"shells_enabled":true,"enabled_devices":["shell:powershell"]}`,
			"an unknown account": `{"version":2,"shells_enabled":true,"shell_account":"root","enabled_devices":["shell:powershell"]}`,
			"switch off":         `{"version":2,"shells_enabled":false,"shell_account":"separate","enabled_devices":["shell:powershell"]}`,
		} {
			t.Run(name, func(t *testing.T) {
				dir := t.TempDir()
				if file != "" {
					if err := os.WriteFile(filepath.Join(dir, prefsFile), []byte(file), 0o600); err != nil {
						t.Fatal(err)
					}
				}
				k, f := runShells(t, dir, allow(ShellSeparate, ShellOwn), powershell)
				k.quiet()
				if s := k.bridge.Status(); s.ShellsEnabled || len(s.Devices) != 0 || k.bridge.Shares() {
					t.Errorf("%+v", s)
				}
				f.set(func() {
					if f.lists != 0 {
						t.Error("looked for shells")
					}
				})
			})
		}
	})

	t.Run("each shell by itself", func(t *testing.T) {
		dir := t.TempDir()
		k, f := runShells(t, dir, allow(ShellSeparate, ShellOwn), powershell, ubuntu)
		if s := k.shellsOn(ShellSeparate); !s.ShellsEnabled || s.Shells.Account != ShellSeparate || s.PhonesEnabled || s.Enabled {
			t.Fatalf("%+v", s)
		}
		eventually(t, "the rows", func() bool { return len(k.bridge.Status().Devices) == 2 })
		k.quiet() // both are off
		k.shellOn(ubuntu)
		k.connect(offered(ubuntu)...)
		// Another distro comes, and stays off. The next list has only what the user turned on.
		f.set(func() { f.devices = []LocalDevice{powershell, arch, ubuntu} })
		eventually(t, "the new distro", func() bool { return k.device(arch.LocalID).Label != "" })
		if k.device(arch.LocalID).Enabled || k.device(powershell.LocalID).Enabled {
			t.Fatal("on by itself")
		}
		k.shellOn(powershell)
		k.wantRegister(offered(powershell, ubuntu)...)
		k.send(`{"type":"registered","devices":[{"id":"rdev_p","kind":"shell","serial":"pc:powershell"},{"id":"rdev_u","kind":"shell","serial":"pc:wsl:Ubuntu"}]}`)
		p, u := k.use(f.fakeTransport, powershell, "rdev_p", 1), k.use(f.fakeTransport, ubuntu, "rdev_u", 2)
		// A stream is for the shell of its lease, and only as a shell.
		k.send(`{"type":"stream_open","stream_id":3,"device_id":"rdev_p","kind":"adb","lease_id":"l_rdev_p","lease_generation":1,"recipient":"scope-dev"}`)
		k.want(`{"type":"stream_close","stream_id":3,"reason":"stale_binding"}`)
		k.send(`{"type":"stream_open","stream_id":4,"device_id":"rdev_p","kind":"shell","lease_id":"l_rdev_u","lease_generation":1,"recipient":"scope-dev"}`)
		k.want(`{"type":"stream_close","stream_id":4,"reason":"stale_binding"}`)
		// One off: only its lease ends.
		k.do("set_device_sharing_enabled", `{"localId":"shell:powershell","enabled":false}`)
		receive(t, p.closed, "cut")
		k.wantRegister(offered(ubuntu)...)
		k.want(`{"type":"stream_close","stream_id":1,"reason":"eof"}`)
		open(t, u, "the other shell")
		// The user takes the other one back, and the fort ends the lease.
		k.send(`{"type":"lease_updated","device_id":"rdev_u","lease_generation":2,"lease":null}`)
		receive(t, u.closed, "cut")
		k.want(`{"type":"stream_close","stream_id":2,"reason":"eof"}`)
		k.stop()

		// The choice stays after a restart; a distro that is new since then is off.
		k, _ = runShells(t, dir, allow(ShellSeparate, ShellOwn), powershell, ubuntu, arch, shell("wsl:new"))
		k.connect(offered(ubuntu)...)
		if s := k.do("set_device_kind_enabled", `{"kind":"shell","enabled":false}`); s.ShellsEnabled || s.Connection != Disabled {
			t.Errorf("%+v", s)
		}
	})

	t.Run("another account", func(t *testing.T) {
		dir := t.TempDir()
		w := sharedShells(ShellSeparate, powershell)
		w.phones, w.enabled["usb:A"] = true, true
		if err := writeSwitches(dir, w); err != nil {
			t.Fatal(err)
		}
		k, f := runShells(t, dir, allow(ShellSeparate, ShellOwn), powershell)
		k.connect(offered(powershell, pixel("A"))...)
		k.send(`{"type":"registered","devices":[{"id":"rdev_p","kind":"shell","serial":"pc:powershell"},{"id":"rdev_a","kind":"adb","serial":"A"}]}`)
		p, phone := k.use(f.fakeTransport, powershell, "rdev_p", 1), k.use(k.phones, pixel("A"), "rdev_a", 2)
		if _, err := k.bridge.ShareShells(t.Context(), home, ShellOwnUnlessApprover); !errors.Is(err, ErrShellAccount) {
			t.Fatalf("took an account that is blocked here: %v", err)
		}
		k.shellsOn(ShellSeparate) // the same one
		open(t, p, "the shell")
		if s := k.shellsOn(ShellOwn); s.Shells.Account != ShellOwn || !s.ShellsEnabled {
			t.Errorf("%+v", s)
		}
		receive(t, p.closed, "cut")
		// The fort hears that the shell is gone, which ends its lease, before it is there again.
		k.wantRegister(offered(pixel("A"))...)
		k.want(`{"type":"stream_close","stream_id":1,"reason":"eof"}`)
		k.wantRegister(offered(powershell, pixel("A"))...)
		open(t, phone, "the phone")
		if d := k.device(powershell.LocalID); d.Lease != nil || d.Streaming {
			t.Errorf("%+v", d)
		}
		f.set(func() {
			if !slices.Equal(f.accounts, []string{ShellSeparate, ShellOwn}) {
				t.Errorf("accounts %q", f.accounts)
			}
		})
		if w := readSwitches(dir); w.account != ShellOwn || !w.shells {
			t.Errorf("saved %+v", w)
		}
		// Removing the fort stops all sharing. The account is this computer's, and stays.
		if err := k.bridge.StopSharing(); err != nil {
			t.Fatal(err)
		}
		saved := readSwitches(dir)
		if saved.account != ShellOwn || saved.shells || saved.shellFort != "" || len(saved.enabled)+len(saved.shellUsers) != 0 {
			t.Errorf("saved %+v", saved)
		}
		if s := k.bridge.Status(); s.ShellsEnabled || s.PhonesEnabled || s.Shells.Account != ShellOwn {
			t.Errorf("%+v", s)
		}
	})

	t.Run("the account stops working", func(t *testing.T) {
		dir := t.TempDir()
		if err := writeSwitches(dir, sharedShells(ShellSeparate, powershell, ubuntu)); err != nil {
			t.Fatal(err)
		}
		k, f := runShells(t, dir, allow(ShellSeparate, ShellOwn), powershell, ubuntu)
		k.connect(offered(powershell, ubuntu)...)
		k.send(`{"type":"registered","devices":[{"id":"rdev_p","kind":"shell","serial":"pc:powershell"},{"id":"rdev_u","kind":"shell","serial":"pc:wsl:Ubuntu"}]}`)
		u := k.use(f.fakeTransport, ubuntu, "rdev_u", 1)
		// A shell that didn't start can be tried again. One that the account hasn't can't.
		slow, without := powershell, ubuntu
		slow.Problem, without.Problem = ShellNoStart, ShellNotWithAccount
		f.set(func() { f.devices = []LocalDevice{slow, without} })
		receive(t, u.closed, "cut")
		k.wantRegister(offered(powershell)...) // without the problem, which is for the user
		k.want(`{"type":"stream_close","stream_id":1,"reason":"eof"}`)
		eventually(t, "the problems", func() bool {
			return k.device(powershell.LocalID).Problem == ShellNoStart && k.device(ubuntu.LocalID).Problem == ShellNotWithAccount
		})
		slow.Problem, without.Problem = ShellUnavailable, ShellUnavailable
		f.set(func() { f.devices = []LocalDevice{slow, without} })
		eventually(t, "no tunnel", func() bool { return k.bridge.Status().Connection == Disabled })
		if s := k.bridge.Status(); !s.ShellsEnabled || !k.device(powershell.LocalID).Enabled || len(s.Devices) != 2 {
			t.Errorf("%+v", s)
		}
		f.set(func() { f.devices = []LocalDevice{powershell} })
		k.connect(offered(powershell)...)
	})
}

// Shells never go on with an account that the user's computer doesn't allow, and no other one
// takes its place.
func TestShellsNeedAnAccount(t *testing.T) {
	k, f := runShells(t, t.TempDir(), allow(ShellOwn), shell("posix"))
	for _, account := range []string{"", ShellSeparate, ShellOwnUnlessApprover, "root"} {
		if _, err := k.bridge.ShareShells(t.Context(), home, account); !errors.Is(err, ErrShellAccount) {
			t.Errorf("%q: %v", account, err)
		}
	}
	if s := k.bridge.Status(); s.ShellsEnabled || s.Shells.Account != "" {
		t.Fatalf("%+v", s)
	}
	k.shellsOn(ShellOwn)
	f.set(func() { f.state = allow(ShellSeparate, ShellOwn) })
	k.shellsOn(ShellSeparate)
	k.do("set_device_kind_enabled", `{"kind":"shell","enabled":false}`)
	f.set(func() { f.state = allow(ShellOwnUnlessApprover, ShellOwn) })
	if _, err := k.bridge.ShareShells(t.Context(), home, ShellSeparate); !errors.Is(err, ErrShellAccount) {
		t.Error(err)
	}
	if s, _ := k.bridge.CheckShells(t.Context()); s.ShellsEnabled || s.Shells.Account != ShellSeparate || s.Shells.Default != ShellOwnUnlessApprover {
		t.Errorf("%+v", s)
	}
}

// The page of the main window runs the interfaces of the fort's services. What it may call can
// take a shell away, and never give one, back either.
func TestShellMainPageCommands(t *testing.T) {
	dir, posix := t.TempDir(), shell("posix")
	k, _ := runShells(t, dir, allow(ShellSeparate, ShellOwn), posix)
	refused := func(when string) {
		t.Helper()
		before := readSwitches(dir)
		for _, c := range [][2]string{
			{"set_device_kind_enabled", `{"kind":"shell","enabled":true}`},
			{"set_device_sharing_enabled", `{"localId":"shell:posix","enabled":true}`},
			{"set_shell_account", `{"account":"own"}`},
		} {
			if _, err := k.bridge.Invoke(t.Context(), c[0], json.RawMessage(c[1])); err == nil {
				t.Errorf("%s: %s %s was answered", when, c[0], c[1])
			}
		}
		if after := readSwitches(dir); !reflect.DeepEqual(before, after) {
			t.Errorf("%s: %+v, before %+v", when, after, before)
		}
	}
	refused("never shared")
	k.shellsOn(ShellSeparate)
	eventually(t, "the row", func() bool { return len(k.bridge.Status().Devices) == 1 })
	refused("the shell is off")
	k.shellOn(posix)
	k.connect(offered(posix)...)
	// Nobody else is let in, whatever the fort says, and the one that the user chose is.
	k.send(`{"type":"registered","devices":[{"id":"rdev_p","kind":"shell","serial":"pc:posix"}]}`)
	k.send(`{"type":"lease_updated","device_id":"rdev_p","lease_generation":1,"lease":{"lease_id":"l1","device_id":"rdev_p","lessee":"intruder"}}`)
	k.send(`{"type":"stream_open","stream_id":1,"device_id":"rdev_p","kind":"shell","lease_id":"l1","lease_generation":1,"recipient":"intruder"}`)
	k.want(`{"type":"stream_close","stream_id":1,"reason":"stale_binding"}`)
	k.send(`{"type":"lease_updated","device_id":"rdev_p","lease_generation":2,"lease":{"lease_id":"l2","device_id":"rdev_p","lessee":"scope-dev"}}`)
	k.send(`{"type":"stream_open","stream_id":2,"device_id":"rdev_p","kind":"shell","lease_id":"l2","lease_generation":2,"recipient":"scope-dev"}`)
	k.want(`{"type":"stream_ready","stream_id":2}`)
	// The switch of phones and serial ports leaves shells as they are, also off.
	k.do("set_device_kind_enabled", `{"kind":"shell","enabled":false}`)
	k.do("set_device_bridge_enabled", `{"enabled":true}`)
	if s := k.bridge.Status(); s.ShellsEnabled {
		t.Errorf("on again: %+v", s)
	}
	refused("shells are off")
}

func TestShellRecipients(t *testing.T) {
	dir, posix := t.TempDir(), shell("posix")
	k, f := runShells(t, dir, allow(ShellSeparate), posix)
	agent, team := Recipient{"agent", "scope-dev"}, Recipient{"team", "tm_1"}
	if _, err := k.bridge.ShareShell(home, posix.LocalID, []Recipient{agent}); err == nil {
		t.Fatal("on while shells are off")
	}
	k.shellsOn(ShellSeparate)
	eventually(t, "the row", func() bool { return len(k.bridge.Status().Devices) == 1 })
	for name, c := range map[string]struct {
		fort, id string
		who      []Recipient
	}{
		"another fort":  {"other", posix.LocalID, []Recipient{agent}},
		"no fort":       {"", posix.LocalID, []Recipient{agent}},
		"nobody":        {home, posix.LocalID, nil},
		"no ID":         {home, posix.LocalID, []Recipient{{"agent", ""}}},
		"another kind":  {home, posix.LocalID, []Recipient{{"user", "x"}}},
		"no such shell": {home, "shell:zsh", []Recipient{agent}},
		"a phone":       {home, "usb:A", []Recipient{agent}},
	} {
		if s, err := k.bridge.ShareShell(c.fort, c.id, c.who); err == nil || s.Devices[0].Enabled {
			t.Errorf("%s: %v", name, err)
		}
	}
	k.shellOn(posix, team)
	k.connect(offered(posix)...)
	k.send(`{"type":"registered","devices":[{"id":"rdev_p","kind":"shell","serial":"pc:posix"}]}`)
	k.send(`{"type":"lease_updated","device_id":"rdev_p","lease_generation":1,"lease":{"lease_id":"l1","device_id":"rdev_p","lessee":"scope-dev"}}`)
	opens := func(n, want string) {
		t.Helper()
		k.send(`{"type":"stream_open","stream_id":` + n + `,"device_id":"rdev_p","kind":"shell","lease_id":"l1","lease_generation":1,"recipient":"scope-dev"}`)
		k.want(want)
	}
	// Who is in a team is the fort's to say. Without an answer nobody is.
	opens("1", `{"type":"stream_close","stream_id":1,"reason":"stale_binding"}`)
	teams := `{"teams":[{"id":"tm_2","members":[{"kind":"agent","principal":"scope-dev"}]},{"id":"tm_1","members":[{"kind":"user","principal":"scope-dev"}]}]}`
	k.nexus.teams.Store(&teams)
	opens("2", `{"type":"stream_close","stream_id":2,"reason":"stale_binding"}`)
	in := `{"teams":[{"id":"tm_1","members":[{"kind":"agent","principal":"scope-dev"}]}]}`
	k.nexus.teams.Store(&in)
	opens("3", `{"type":"stream_ready","stream_id":3}`)
	p := receive(t, f.phones, "open")
	// Somebody else goes: the one that has the shell keeps it.
	k.shellOn(posix, Recipient{"agent", "web-dev"})
	if _, err := k.bridge.RemoveShellRecipients(t.Context(), posix.LocalID, []Recipient{{"agent", "web-dev"}}); err != nil {
		t.Fatal(err)
	}
	open(t, p, "the shell")
	// Its team goes: the use ends at once, and the shell stays on.
	if s, err := k.bridge.RemoveShellRecipients(t.Context(), posix.LocalID, []Recipient{team}); err != nil || !s.Devices[0].Enabled || len(s.Devices[0].Recipients) != 0 {
		t.Fatalf("%+v, %v", s, err)
	}
	receive(t, p.closed, "cut")
	if w := readSwitches(dir); len(w.shellUsers) != 0 || !w.enabled[posix.LocalID] {
		t.Errorf("saved %+v", w)
	}
}

func TestShellsOnly(t *testing.T) {
	dir := t.TempDir()
	if err := writeSwitches(dir, switches{phones: true, serial: true, browsers: true, enabled: map[string]bool{"usb:A": true}}); err != nil {
		t.Fatal(err)
	}
	f := &fakeShells{fakeTransport: newFake(shell("posix")), state: allow(ShellOwnUnlessApprover, ShellOwn)}
	k := runKinds(t, dir, func(o *Options) { o.Shells, o.ShellsOnly, o.FortID = f, true, func() string { return home } }, []LocalDevice{pixel("A")}, []LocalDevice{port("S")}, []LocalDevice{tab("B")})
	k.quiet()
	for _, c := range [][2]string{{"set_device_bridge_enabled", `{"enabled":true}`}, {"set_device_kind_enabled", `{"kind":"adb","enabled":true}`}, {"set_device_kind_enabled", `{"kind":"browser","enabled":true}`}} {
		if _, err := k.bridge.Invoke(t.Context(), c[0], json.RawMessage(c[1])); !errors.Is(err, ErrUnsupported) {
			t.Errorf("%s: %v", c, err)
		}
	}
	if s := k.shellsOn(ShellOwnUnlessApprover); !s.ShellsOnly || !s.ShellsEnabled || s.Enabled || s.BrowsersEnabled {
		t.Errorf("%+v", s)
	}
	eventually(t, "the shell", func() bool { return len(k.bridge.Status().Devices) == 1 })
	k.shellOn(shell("posix"))
	k.connect(offered(shell("posix"))...)
	k.phones.set(func() {
		if k.phones.lists != 0 {
			t.Error("looked for phones")
		}
	})
	b, _ := json.Marshal(k.bridge.Status())
	if !strings.Contains(string(b), `"shells_only":true`) {
		t.Errorf("%s", b)
	}
}

// Without shells in the app, nothing that the file says turns them on.
func TestNoShells(t *testing.T) {
	dir := t.TempDir()
	if err := writeSwitches(dir, sharedShells(ShellOwn, shell("posix"))); err != nil {
		t.Fatal(err)
	}
	k := runKinds(t, dir, nil, nil, nil, nil)
	if s := k.bridge.Status(); s.ShellsEnabled || s.Shells != nil || k.bridge.Shares() {
		t.Errorf("%+v", s)
	}
	if _, err := k.bridge.Invoke(t.Context(), "check_shell_account", nil); err == nil {
		t.Error("looked for accounts")
	}
	if _, err := k.bridge.ShareShells(t.Context(), home, ShellOwn); err == nil {
		t.Error("turned shells on")
	}
}
