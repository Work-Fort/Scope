// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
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
	return runKinds(t, dir, func(o *Options) { o.Shells = f }, []LocalDevice{pixel("A")}, nil, nil), f
}

func TestShellLeaseTargetAndRevoke(t *testing.T) {
	powershell, ubuntu, arch := shell("powershell"), shell("wsl:Ubuntu"), shell("wsl:Arch")

	t.Run("off until the user turns it on", func(t *testing.T) {
		for name, file := range map[string]string{
			"no file":            "",
			"version 1":          `{"enabled":true,"phones_enabled":true}`,
			"before shells":      `{"version":2,"phones_enabled":false,"serial_enabled":false,"browsers_enabled":true,"enabled_devices":["shell:powershell"]}`,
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
		if s := k.do("set_device_kind_enabled", `{"kind":"shell","enabled":true}`); !s.ShellsEnabled || s.Shells.Account != ShellSeparate || s.PhonesEnabled || s.Enabled {
			t.Fatalf("%+v", s)
		}
		eventually(t, "the rows", func() bool { return len(k.bridge.Status().Devices) == 2 })
		k.quiet() // both are off
		k.do("set_device_sharing_enabled", `{"localId":"shell:wsl:Ubuntu","enabled":true}`)
		k.connect(offered(ubuntu)...)
		// Another distro comes, and stays off. The next list has only what the user turned on.
		f.set(func() { f.devices = []LocalDevice{powershell, arch, ubuntu} })
		eventually(t, "the new distro", func() bool { return k.device(arch.LocalID).Label != "" })
		if k.device(arch.LocalID).Enabled || k.device(powershell.LocalID).Enabled {
			t.Fatal("on by itself")
		}
		k.do("set_device_sharing_enabled", `{"localId":"shell:powershell","enabled":true}`)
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
		if err := writeSwitches(dir, switches{shells: true, account: ShellSeparate, phones: true, enabled: map[string]bool{powershell.LocalID: true, "usb:A": true}}); err != nil {
			t.Fatal(err)
		}
		k, f := runShells(t, dir, allow(ShellSeparate, ShellOwn), powershell)
		k.connect(offered(powershell, pixel("A"))...)
		k.send(`{"type":"registered","devices":[{"id":"rdev_p","kind":"shell","serial":"pc:powershell"},{"id":"rdev_a","kind":"adb","serial":"A"}]}`)
		p, phone := k.use(f.fakeTransport, powershell, "rdev_p", 1), k.use(k.phones, pixel("A"), "rdev_a", 2)
		if _, err := k.bridge.Invoke(t.Context(), "set_shell_account", json.RawMessage(`{"account":"own_unless_approver"}`)); !errors.Is(err, ErrShellAccount) {
			t.Fatalf("took an account that is blocked here: %v", err)
		}
		k.do("set_shell_account", `{"account":"separate"}`) // the same one
		open(t, p, "the shell")
		if s := k.do("set_shell_account", `{"account":"own"}`); s.Shells.Account != ShellOwn || !s.ShellsEnabled {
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
		// Nothing is left of that choice once the user stops sharing.
		if err := k.bridge.StopSharing(); err != nil {
			t.Fatal(err)
		}
		if w := readSwitches(dir); w.account != "" || w.shells || k.bridge.Status().ShellsEnabled {
			t.Errorf("saved %+v", w)
		}
		f.set(func() {
			if f.accounts[len(f.accounts)-1] != "" {
				t.Errorf("accounts %q", f.accounts)
			}
		})
	})

	t.Run("the account stops working", func(t *testing.T) {
		dir := t.TempDir()
		if err := writeSwitches(dir, switches{shells: true, account: ShellSeparate, enabled: map[string]bool{powershell.LocalID: true, ubuntu.LocalID: true}}); err != nil {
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

// Turning shells on never picks the user's own account where that could approve sudo.
func TestShellsNeedAnAccount(t *testing.T) {
	dir := t.TempDir()
	k, f := runShells(t, dir, allow(ShellOwn), shell("posix"))
	on := json.RawMessage(`{"kind":"shell","enabled":true}`)
	if _, err := k.bridge.Invoke(t.Context(), "set_device_kind_enabled", on); !errors.Is(err, ErrShellAccount) {
		t.Fatal(err)
	}
	if s := k.bridge.Status(); s.ShellsEnabled || s.Shells.Account != "" {
		t.Fatalf("%+v", s)
	}
	k.do("set_shell_account", `{"account":"own"}`)
	if s := k.do("set_device_kind_enabled", string(on)); !s.ShellsEnabled || s.Shells.Account != ShellOwn {
		t.Fatalf("%+v", s)
	}
	k.do("set_device_kind_enabled", `{"kind":"shell","enabled":false}`)
	// The chosen account no longer works: shells stay off, and no other one takes its place.
	k.do("set_device_kind_enabled", string(on))
	f.set(func() { f.state = allow(ShellSeparate, ShellOwn) })
	k.do("set_shell_account", `{"account":"separate"}`)
	k.do("set_device_kind_enabled", `{"kind":"shell","enabled":false}`)
	f.set(func() { f.state = allow(ShellOwnUnlessApprover, ShellOwn) })
	if _, err := k.bridge.Invoke(t.Context(), "set_device_kind_enabled", on); !errors.Is(err, ErrShellAccount) {
		t.Error(err)
	}
	if s, _ := k.bridge.CheckShells(t.Context()); s.ShellsEnabled || s.Shells.Account != ShellSeparate || s.Shells.Default != ShellOwnUnlessApprover {
		t.Errorf("%+v", s)
	}
}

func TestShellsOnly(t *testing.T) {
	dir := t.TempDir()
	if err := writeSwitches(dir, switches{phones: true, serial: true, browsers: true, enabled: map[string]bool{"usb:A": true}}); err != nil {
		t.Fatal(err)
	}
	f := &fakeShells{fakeTransport: newFake(shell("posix")), state: allow(ShellOwnUnlessApprover, ShellOwn)}
	k := runKinds(t, dir, func(o *Options) { o.Shells, o.ShellsOnly = f, true }, []LocalDevice{pixel("A")}, []LocalDevice{port("S")}, []LocalDevice{tab("B")})
	k.quiet()
	for _, c := range [][2]string{{"set_device_bridge_enabled", `{"enabled":true}`}, {"set_device_kind_enabled", `{"kind":"adb","enabled":true}`}, {"set_device_kind_enabled", `{"kind":"browser","enabled":true}`}} {
		if _, err := k.bridge.Invoke(t.Context(), c[0], json.RawMessage(c[1])); !errors.Is(err, ErrUnsupported) {
			t.Errorf("%s: %v", c, err)
		}
	}
	if s := k.do("set_device_kind_enabled", `{"kind":"shell","enabled":true}`); !s.ShellsOnly || !s.ShellsEnabled || s.Enabled || s.BrowsersEnabled {
		t.Errorf("%+v", s)
	}
	eventually(t, "the shell", func() bool { return len(k.bridge.Status().Devices) == 1 })
	k.do("set_device_sharing_enabled", `{"localId":"shell:posix","enabled":true}`)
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
	if err := writeSwitches(dir, switches{shells: true, account: ShellOwn, enabled: map[string]bool{"shell:posix": true}}); err != nil {
		t.Fatal(err)
	}
	k := runKinds(t, dir, nil, nil, nil, nil)
	if s := k.bridge.Status(); s.ShellsEnabled || s.Shells != nil || k.bridge.Shares() {
		t.Errorf("%+v", s)
	}
	for _, command := range []string{"check_shell_account", "set_shell_account"} {
		if _, err := k.bridge.Invoke(t.Context(), command, json.RawMessage(`{"account":"own"}`)); err == nil {
			t.Error("took " + command)
		}
	}
}
