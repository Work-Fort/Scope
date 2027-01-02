// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/devicebridge"
	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
	"github.com/Work-Fort/Scope/go/scope/internal/shellbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/webview"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

// The main page runs the interfaces of the fort's services. It can show the window and take
// shells away. Nothing that it calls turns one on, for anybody or with another fort.
func TestShellMainInvokeCannotEnableOrRetarget(t *testing.T) {
	a := parts(t)
	ctx := t.Context()
	can := a.host.Bootstrap().Capabilities
	for _, c := range shellCommands {
		if !slices.Contains(can, c) {
			t.Errorf("%s isn't offered", c)
		}
	}
	for _, c := range append([]string{"set_shell_account"}, shellWindowCommands...) {
		if slices.Contains(can, c) {
			t.Errorf("the main page may call %s", c)
		}
		if _, err := a.answer(ctx, c, json.RawMessage(`{"account":"own","recipients":[{"kind":"agent","id":"x"}]}`)); err == nil {
			t.Errorf("%s was answered", c)
		}
	}
	for _, c := range shellWindowCommands {
		if _, err := a.shells.invokeMain(ctx, c, nil); err == nil {
			t.Errorf("%s was answered as the main page's", c)
		}
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s could be given to the main page", c)
				}
			}()
			a.route([]string{c}, a.answer)
		}()
	}

	show := func(fort string) {
		t.Helper()
		if err := a.host.Show(ctx, fort); err != nil {
			t.Fatal(err)
		}
	}
	signIn := func(fort, address string) {
		t.Helper()
		if err := a.host.SaveSignIn(ctx, fort, address, "http://127.0.0.1:2", "scope", "http://127.0.0.1:0/cb"); err != nil {
			t.Fatal(err)
		}
	}
	status := func() devicebridge.Status { return a.bridge.Status() }
	// on is what the user does in the window, for the fort that is shown.
	var localID string
	on := func() {
		t.Helper()
		ask, err := a.askAccount()
		if err != nil {
			t.Fatal(err)
		}
		if err := a.shareShells(ctx, ask, devicebridge.ShellOwn); err != nil {
			t.Fatal(err)
		}
		a.bridge.Rescan()
		eventually(t, "a shell", func() bool {
			i := slices.IndexFunc(status().Devices, func(d devicebridge.DeviceStatus) bool { return d.Kind == devicebridge.ShellKind })
			if i >= 0 {
				localID = status().Devices[i].LocalID
			}
			return i >= 0
		})
		if _, err := a.bridge.ShareShell(ask.fortID, localID, []devicebridge.Recipient{{Kind: "agent", ID: "scope-dev"}}); err != nil {
			t.Fatal(err)
		}
	}
	// gone waits until the bridge lists no shell any more. It does that on its own some time
	// after shells go off, and with the shell go its recipients: a change that the page didn't make.
	gone := func() {
		t.Helper()
		a.bridge.Rescan()
		eventually(t, "no shells", func() bool {
			return !slices.ContainsFunc(status().Devices, func(d devicebridge.DeviceStatus) bool { return d.Kind == devicebridge.ShellKind })
		})
	}
	shells := func(s devicebridge.Status) (on bool, who []devicebridge.Recipient) {
		for _, d := range s.Devices {
			if d.LocalID == localID {
				on, who = d.Enabled, d.Recipients
			}
		}
		return s.ShellsEnabled && on, who
	}
	// cant tries everything that the page has to turn shells on.
	cant := func(when string) {
		t.Helper()
		before, fort := status(), a.bridgeFort.get()
		for _, c := range [][2]string{
			{"set_device_kind_enabled", `{"kind":"shell","enabled":true}`},
			{"set_device_sharing_enabled", `{"localId":"` + devicebridge.ShellLocalID("posix") + `","enabled":true}`},
			{"set_device_sharing_enabled", `{"localId":"` + localID + `","enabled":true,"recipients":[{"kind":"agent","id":"x"}]}`},
			{"set_shell_account", `{"account":"separate"}`},
		} {
			if _, err := a.answer(ctx, c[0], json.RawMessage(c[1])); err == nil {
				t.Errorf("%s: %s %s was answered", when, c[0], c[1])
			}
		}
		if a.bridgeFort.get() != fort {
			t.Errorf("%s: the devices moved to %s", when, a.bridgeFort.get())
		}
		wasOn, hadIt := shells(before)
		isOn, haveIt := shells(status())
		if wasOn != isOn || !reflect.DeepEqual(hadIt, haveIt) || before.ShellsEnabled != status().ShellsEnabled || !reflect.DeepEqual(before.Shells, status().Shells) {
			t.Errorf("%s: %+v, before %+v", when, status(), before)
		}
	}
	off := func(when string) {
		t.Helper()
		if on, who := shells(status()); on || status().ShellsEnabled || len(who) != 0 {
			t.Errorf("%s: %+v", when, status())
		}
		if status().Shells.Account != devicebridge.ShellOwn {
			t.Errorf("%s: the account is %q", when, status().Shells.Account)
		}
	}

	a.work.Go(func() { a.bridge.Run(a.ctx) })
	signIn("team", "http://127.0.0.1:1")
	signIn("other", "http://127.0.0.1:3")
	show("team")
	cant("never shared")
	on()
	cant("shared")

	// Another fort that is shown changes nothing, and the window for the account stays with
	// the fort that has the shells.
	show("other")
	if yes, _ := shells(status()); !yes {
		t.Error("off when another fort is shown")
	}
	cant("another fort is shown")
	if ask, err := a.askAccount(); err != nil || ask.fort != "team" || ask.turnOn {
		t.Errorf("%+v, %v", ask, err)
	}
	if ask, err := a.askAccess(localID); err != nil || ask.fort != "team" || ask.turnOn || ask.shell.LocalID != localID {
		t.Errorf("%+v, %v", ask, err)
	}

	// The page can turn a shell off, and then only the window turns it on.
	if _, err := a.answer(ctx, "set_device_sharing_enabled", json.RawMessage(`{"localId":"`+localID+`","enabled":false}`)); err != nil {
		t.Fatal(err)
	}
	cant("the shell is off")
	if ask, err := a.askAccess(localID); err != nil || !ask.turnOn {
		t.Errorf("%+v, %v", ask, err)
	}
	if _, err := a.answer(ctx, "set_device_kind_enabled", json.RawMessage(`{"kind":"shell","enabled":false}`)); err != nil {
		t.Fatal(err)
	}
	gone()
	cant("shells are off")
	if _, err := a.askAccess(localID); err == nil {
		t.Error("a shell can be turned on by itself")
	}

	// The switch for phones and serial ports moves those to the fort that is shown. Shells
	// don't go along.
	if hasDeviceBridge {
		show("team")
		on()
		show("other")
		for _, enabled := range []string{"false", "true"} {
			if _, err := a.answer(ctx, "set_device_bridge_enabled", json.RawMessage(`{"enabled":`+enabled+`}`)); err != nil {
				t.Fatal(err)
			}
		}
		if a.bridgeFort.get() != "other" {
			t.Fatal("the devices didn't move")
		}
		off("the devices moved")
		gone()
		cant("the devices moved")
	}

	// A window that was open all along is for its own fort, at the address that it had.
	show("team")
	ask, err := a.askAccount()
	if err != nil {
		t.Fatal(err)
	}
	on()
	a.ready.Store(true)
	defer a.ready.Store(false)
	signIn("team", "http://127.0.0.1:4")
	a.fortsChanged()
	off("the fort has another address")
	if err := a.shareShells(ctx, ask, devicebridge.ShellOwn); !errors.Is(err, devicebridge.ErrShellFort) {
		t.Errorf("saved for the earlier address: %v", err)
	}
	off("saved for the earlier address")

	// Its server isn't the main page's.
	s, err := a.shells.serve(ask)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	defer a.shells.cancel()
	window, main := s.Bootstrap(), a.host.Bootstrap()
	if !slices.Equal(window.Capabilities, shellWindowCommands) || window.Origin == main.Origin || window.Token == main.Token {
		t.Errorf("the window's server: %v", window.Capabilities)
	}
}

func TestShellWindowOpensAndEnds(t *testing.T) {
	a := parts(t)
	ask := shellAsk{task: taskAccess, fort: "team", fortID: "team x"}
	var got webview.Options
	a.shells.openWindow = func(o webview.Options) (*webview.Window, error) { got = o; return &webview.Window{}, nil }
	if err := a.shells.create(ask); err != nil || a.shells.window == nil {
		t.Fatal(err)
	}
	if got.Page.Token != a.shells.server.Bootstrap().Token || got.Title != "Shells - WorkFort" || got.Width != 640 || got.Height != 640 {
		t.Errorf("%+v", got)
	}
	got.Closed()
	if a.shells.window != nil || a.shells.server != nil || a.shells.cancel != nil {
		t.Error("the window isn't forgotten")
	}
	// One that is gone before Open returns would else block every later one.
	a.shells.openWindow = func(o webview.Options) (*webview.Window, error) { o.Closed(); return &webview.Window{}, nil }
	if err := a.shells.create(ask); err == nil || a.shells.window != nil || a.shells.server != nil {
		t.Errorf("kept a window that is gone: %v", err)
	}
}

// shellFort is a fort with a Hive that keeps who may use the shell, and a bridge with the real
// shells of this computer.
type shellFort struct {
	*fort
	t       *testing.T
	id      string // of the fort (app.fortID)
	serial  string
	closed  int // windows
	hive    sync.Mutex
	grants  []wire.Grantee
	members map[string][]string // of a team
	fails   bool
}

func (f *shellFort) Call(ctx context.Context, service, method, path string, body []byte) (int, []byte, error) {
	if service != "hive" {
		return f.fort.Call(ctx, service, method, path, body)
	}
	return f.askHive(ctx, method, path, body)
}

func (f *shellFort) askHive(_ context.Context, method, path string, body []byte) (int, []byte, error) {
	f.hive.Lock()
	defer f.hive.Unlock()
	if f.fails {
		return 0, nil, errors.New("no answer")
	}
	if path == "/v1/directory/teams" {
		var teams []map[string]any
		for id, members := range f.members {
			var list []map[string]string
			for _, m := range members {
				list = append(list, map[string]string{"kind": "agent", "principal": m})
			}
			teams = append(teams, map[string]any{"id": id, "members": list})
		}
		b, err := json.Marshal(map[string]any{"teams": teams})
		return http.StatusOK, b, err
	}
	if path != "/v1/me/devices/shell/"+f.serial+"/grants" {
		f.t.Errorf("%s %s", method, path)
		return http.StatusNotFound, nil, nil
	}
	switch method {
	case http.MethodPut:
		all, err := wire.ReadDeviceGrants(body) // the same fields
		if err != nil {
			f.t.Error(err)
		}
		f.grants = all
	case http.MethodDelete:
		f.grants = nil
	}
	b, err := wire.PutDeviceGrants(f.grants)
	return http.StatusOK, b, err
}

// put is what any page with the user's session can do: it doesn't ask the app.
func (f *shellFort) put(all ...wire.Grantee) {
	f.hive.Lock()
	defer f.hive.Unlock()
	f.grants = all
}

func (f *shellFort) window(task shellTask) *shellSetup {
	s := &shellSetup{ask: shellAsk{task: task, fort: "x", fortID: f.id, fortName: "Workshop"}, open: f.t.Context(), bridge: f.bridge,
		theme: func(context.Context) string { return "dark" }, close: func() { f.closed++ }, hive: f.askHive,
		share: func(ctx context.Context, ask shellAsk, account string) error {
			_, err := f.bridge.ShareShells(ctx, ask.fortID, account)
			return err
		}}
	if task == taskAccess {
		s.ask.shell = f.row().LocalDevice
		s.ask.turnOn = !f.row().Enabled
	}
	return s
}

func (f *shellFort) row() (d devicebridge.DeviceStatus) {
	f.t.Helper()
	eventually(f.t, "the row", func() bool {
		i := slices.IndexFunc(f.bridge.Status().Devices, func(x devicebridge.DeviceStatus) bool {
			return x.LocalID == devicebridge.ShellLocalID(shellbridge.Posix)
		})
		if i >= 0 {
			d = f.bridge.Status().Devices[i]
		}
		return i >= 0
	})
	return d
}

func (f *shellFort) invoke(s *shellSetup, command, args string) any {
	f.t.Helper()
	got, err := s.invoke(f.t.Context(), command, json.RawMessage(args))
	if err != nil {
		f.t.Fatalf("%s %s: %v", command, args, err)
	}
	return got
}

// registered waits for the shell, and registers it.
func (f *shellFort) registered() {
	f.t.Helper()
	for {
		m := within(f.t, f.frames, "register")
		if devices, _ := m["devices"].([]any); m["type"] == "register" && len(devices) == 1 {
			if d := devices[0].(map[string]any); d["kind"] != "shell" || d["serial"] != f.serial {
				f.t.Fatalf("%v", d)
			}
			f.send(`{"type":"registered","devices":[{"id":"rdev_b","kind":"shell","serial":%q}]}`, f.serial)
			return
		}
	}
}

// stream lends the shell to an agent, as Nexus does for one on Hive's list, and opens it.
func (f *shellFort) stream(agent string) (c *agentConn, refused string) {
	f.t.Helper()
	f.agent = agent
	f.lendTo(agent)
	// Else the stream could be refused for its lease, which says nothing about the user's choice.
	eventually(f.t, "the lease of "+agent, func() bool { l := f.row().Lease; return l != nil && l.Lessee == agent })
	c = f.openAs("shell", f.leases)
	return c, within(f.t, c.opened, "stream")
}

// exec is a command of the agent, and its output.
func (f *shellFort) exec(agent string) *agentConn {
	f.t.Helper()
	c, why := f.stream(agent)
	if why != "" {
		f.t.Fatalf("%s isn't let in: %s", agent, why)
	}
	client, err := shellbridge.Connect(c)
	if err != nil {
		f.t.Fatal(err)
	}
	var out strings.Builder
	r, err := client.Exec(f.t.Context(), &shellv1.Exec{Command: "printf 'ran for %s' " + agent}, func(s shellv1.OutputStream, b []byte) error {
		out.Write(b)
		return nil
	})
	if err != nil || r.GetExecResult() == nil || out.String() != "ran for "+agent {
		f.t.Fatalf("%q, %v, %v", out.String(), r, err)
	}
	return c
}

func (f *shellFort) refuses(when, agent string) {
	f.t.Helper()
	if _, why := f.stream(agent); why != "stale_binding" {
		f.t.Errorf("%s: %s got %q", when, agent, why)
	}
}

// TestShellTrustedWindowGrantExecRevoke: the user turns shells on and allows an agent in the
// window, the agent runs a command in the real shell, and it ends when the user takes it away.
// The fort is the one in the app, or another. Nexus names an ephemeral worker by the agent that
// it works as, so a worker is let in as its agent or by a team, and is refused like any other.
func TestShellTrustedWindowGrantExecRevoke(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("it runs a command of a POSIX shell")
	}
	for name, id := range map[string]string{"Embedded": stack.LocalFortID, "Connected": "team https://team.example"} {
		t.Run(name, func(t *testing.T) { testShellWindow(t, id) })
	}
}

func testShellWindow(t *testing.T, id string) {
	dir := t.TempDir()
	f := &shellFort{fort: newNexus(t), t: t, id: id, members: map[string][]string{"tm_web": {"web-worker"}}}
	shells := newShells(dir, dir, func(string) string { return "" })
	f.bridge = devicebridge.New(devicebridge.Options{Nexus: f, Shells: shells, ShellsOnly: true, ConfigDir: dir, FortID: func() string { return id }})
	f.run()

	// "Account for agents".
	account := f.window(taskAccount)
	if s := f.invoke(account, "shell_window_state", "").(shellWindowState); s.FortName != "Workshop" || s.Shells == nil || len(s.Shared) != 0 || s.Shell != nil {
		t.Fatalf("%+v", s)
	}
	for _, c := range []string{"shell_window_allowed", "shell_window_add", "shell_window_remove"} {
		if _, err := account.invoke(t.Context(), c, json.RawMessage(`{"recipients":[{"kind":"agent","id":"x"}]}`)); err == nil {
			t.Errorf("the window for the account answered %s", c)
		}
	}
	f.invoke(account, "shell_window_close", "")
	if s := f.bridge.Status(); s.ShellsEnabled || s.Shells.Account != "" {
		t.Errorf("closing it saved %+v", s)
	}
	if _, err := account.invoke(t.Context(), "shell_window_save", json.RawMessage(`{"account":"root"}`)); err == nil {
		t.Error("saved an unknown account")
	}
	f.closed = 0
	f.invoke(account, "shell_window_save", `{"account":"own"}`)
	if s := f.bridge.Status(); !s.ShellsEnabled || s.Shells.Account != devicebridge.ShellOwn || f.closed != 1 {
		t.Fatalf("%+v, closed %d times", s, f.closed)
	}

	// "Who can use" one shell.
	d := f.row()
	f.serial = d.Serial
	if d.Enabled {
		t.Fatal("the shell is on")
	}
	access := f.window(taskAccess)
	if s := f.invoke(access, "shell_window_state", "").(shellWindowState); !s.TurnOn || s.Shell.LocalID != d.LocalID || s.Shells != nil {
		t.Errorf("%+v", s)
	}
	for _, c := range []string{"shell_window_save", "shell_window_check"} {
		if _, err := access.invoke(t.Context(), c, json.RawMessage(`{"account":"own"}`)); err == nil {
			t.Errorf("the window for who can use it answered %s", c)
		}
	}
	allowed := func(s *shellSetup, command, args string, want ...devicebridge.Recipient) {
		t.Helper()
		if got := f.invoke(s, command, args).([]devicebridge.Recipient); !slices.Equal(got, want) {
			t.Errorf("%s: %v, want %v", command, got, want)
		}
	}
	dev, web := devicebridge.Recipient{Kind: "agent", ID: "scope-dev"}, devicebridge.Recipient{Kind: "team", ID: "tm_web"}
	allowed(access, "shell_window_allowed", "")
	f.invoke(access, "shell_window_close", "")
	if _, err := access.invoke(t.Context(), "shell_window_add", json.RawMessage(`{"recipients":[]}`)); err == nil || f.row().Enabled {
		t.Errorf("on for nobody: %v", err)
	}
	// What the fort doesn't take isn't on.
	f.fails = true
	if _, err := access.invoke(t.Context(), "shell_window_add", json.RawMessage(`{"recipients":[{"kind":"agent","id":"scope-dev"}]}`)); err == nil || f.row().Enabled {
		t.Errorf("on without the fort: %v", err)
	}
	f.fails = false
	// Somebody on Hive's list isn't shown as allowed: the user didn't choose them here.
	f.put(wire.Grantee{Kind: "agent", ID: "intruder"})
	allowed(access, "shell_window_add", `{"recipients":[{"kind":"agent","id":"scope-dev"}]}`, dev)
	f.registered()
	f.refuses("only on Hive's list", "intruder")
	f.refuses("a machine of the user's own", "my-machine")
	c := f.exec("scope-dev")

	// A team, for a worker of one of its agents.
	f.refuses("its team isn't allowed", "web-worker")
	within(t, c.closed, "the end of the earlier lease")
	allowed(access, "shell_window_add", `{"recipients":[{"kind":"team","id":"tm_web"}]}`, dev, web)
	c = f.exec("web-worker")

	// "Remove" ends it at once, also for those whom the fort still lets in.
	before := slices.Clone(f.grants)
	allowed(access, "shell_window_remove", `{"recipients":[{"kind":"team","id":"tm_web"}]}`, dev)
	within(t, c.closed, "the end of the removed team's")
	if slices.Contains(f.grants, wire.Grantee(web)) || !slices.Contains(f.grants, wire.Grantee(dev)) {
		t.Errorf("Hive has %v", f.grants)
	}
	f.put(before...)
	f.registered() // it was away for a moment, so that the lease ends
	f.refuses("removed", "web-worker")

	// The main page turns it off. The window turns it on again, for those whom it shows.
	c = f.exec("scope-dev")
	if _, err := f.bridge.Invoke(t.Context(), "set_device_sharing_enabled", json.RawMessage(`{"localId":"`+d.LocalID+`","enabled":false}`)); err != nil {
		t.Fatal(err)
	}
	within(t, c.closed, "the end of the shell that is off")
	again := f.window(taskAccess)
	if s := f.invoke(again, "shell_window_state", "").(shellWindowState); !s.TurnOn {
		t.Errorf("%+v", s)
	}
	allowed(again, "shell_window_allowed", "", dev)
	allowed(again, "shell_window_add", `{"recipients":[]}`, dev)
	f.registered()
	f.refuses("removed earlier", "web-worker")
	f.exec("scope-dev")

	// The switch for all of them too. "Save" names what it turns on again.
	if _, err := f.bridge.Invoke(t.Context(), "set_device_kind_enabled", json.RawMessage(`{"kind":"shell","enabled":false}`)); err != nil {
		t.Fatal(err)
	}
	account = f.window(taskAccount)
	want := []devicebridge.SharedShell{{LocalID: d.LocalID, Label: d.Label, Recipients: []devicebridge.Recipient{dev}}}
	got := f.invoke(account, "shell_window_state", "").(shellWindowState).Shared
	if len(got) == 1 && got[0].Label == "posix" {
		got[0].Label = d.Label // a shell that isn't in the list has no better name
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%+v, want %+v", got, want)
	}
	f.invoke(account, "shell_window_save", `{"account":"own"}`)
	f.registered()
	f.exec("scope-dev")
}
