// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"encoding/json"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/browserbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/desktop/update"
	"github.com/Work-Fort/Scope/go/scope/internal/devicebridge"
	"github.com/Work-Fort/Scope/go/scope/internal/nativemessaging"
	"github.com/Work-Fort/Scope/go/scope/internal/sudoapproval"
)

// parts is the app without its windows.
func parts(t *testing.T) *app {
	dir := t.TempDir()
	a := &app{at: places{config: filepath.Join(dir, "c"), data: filepath.Join(dir, "d"), database: filepath.Join(dir, "scope.db")},
		web: fstest.MapFS{"index.html": {Data: []byte("shell")}, "sudo-approval.html": {Data: []byte("review")}, "new-browser.html": {Data: []byte("setup")},
			"browser-request.html": {Data: []byte("request")}, "share-files.html": {Data: []byte("files")}, "printer.html": {Data: []byte("printer")},
			"shells.html":          {Data: []byte("shells")},
			"enroll-computer.html": {Data: []byte("enroll")}, "restart-notice.html": {Data: []byte("notice")}}}
	if err := a.start(update.Record(true)); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.stop)
	return a
}

// The main page runs the interfaces of the fort's services: it must not get to approve
// anything, whatever the parts offer.
func TestMainPageCantApprove(t *testing.T) {
	a := parts(t)
	can := a.host.Bootstrap().Capabilities
	for _, c := range sudoapproval.ReviewCommands {
		if slices.Contains(can, c) {
			t.Errorf("the main page may call %s", c)
		}
		if _, err := a.answer(context.Background(), c, json.RawMessage(`{"id":"x","approve":true}`)); err == nil {
			t.Errorf("%s was answered", c)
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
	for _, c := range can {
		if strings.HasPrefix(c, "sudo_") && !slices.Contains(sudoapproval.MainCommands, c) {
			t.Errorf("unexpected %s", c)
		}
	}
}

// Every part answers through the one list of commands.
func TestCommandsReachTheirParts(t *testing.T) {
	a := parts(t)
	can := a.host.Bootstrap().Capabilities
	for command, args := range map[string]string{
		"get_host_time_zone": "{}", "desktop_prefs_get": "{}", "get_app_update_state": "{}", "get_binary_updated": "{}",
		"list_media_downloads": "{}", "local_quit_policy_get": "{}", "local_app_list": "{}",
		"get_last_location": "{}", "hardware_key_status": `{"requestId":"req_1"}`, "certificate_renewal_pins": "{}", "certificate_renewal_discover": "{}",
	} {
		if !slices.Contains(can, command) {
			t.Errorf("%s isn't offered", command)
		}
		if _, err := a.answer(context.Background(), command, json.RawMessage(args)); err != nil {
			t.Errorf("%s: %v", command, err)
		}
	}
	for _, command := range []string{"local_pick_directory", "start_media_download", "show_desktop_notification", "restart_workfort",
		"local_init", "local_app_install", "get_shell_preferences", "hardware_key_open", "certificate_renewal_import", "certificate_renewal_open"} {
		if !slices.Contains(can, command) {
			t.Errorf("%s isn't offered", command)
		}
	}
}

// Without the rest of the bridge, the page is told that there are only shells, and nothing
// else can be turned on.
func TestTheDeviceBridgeIsAllOrShells(t *testing.T) {
	a := parts(t)
	for _, command := range devicebridge.Commands {
		if !slices.Contains(a.host.Bootstrap().Capabilities, command) {
			t.Errorf("%s isn't offered", command)
		}
	}
	got, err := a.answer(context.Background(), "get_device_bridge_status", json.RawMessage("{}"))
	if err != nil {
		t.Fatal(err)
	}
	if s := got.(devicebridge.Status); s.ShellsOnly == hasDeviceBridge || s.Shells == nil || s.ShellsEnabled {
		t.Errorf("%+v", s)
	}
	_, err = a.answer(context.Background(), "set_device_kind_enabled", json.RawMessage(`{"kind":"adb","enabled":true}`))
	if (err == nil) != hasDeviceBridge {
		t.Errorf("phones: %v", err)
	}
}

// Phones stay shared with the fort that was shown when the user turned sharing on.
func TestPhonesStayWithTheirFort(t *testing.T) {
	if !hasDeviceBridge {
		t.Skip("no device bridge here")
	}
	a := parts(t)
	ctx := context.Background()
	do := func(command, args string) any {
		t.Helper()
		got, err := a.answer(ctx, command, json.RawMessage(args))
		if err != nil {
			t.Fatalf("%s: %v", command, err)
		}
		return got
	}
	shared := func(want string) {
		t.Helper()
		if s := do("get_device_bridge_status", "{}").(devicebridge.Status); s.Fort != want || s.FortName == "" {
			t.Errorf("shared with %q (%q), want %q", s.Fort, s.FortName, want)
		}
	}
	open := func(name string) {
		t.Helper()
		if err := a.host.SaveSignIn(ctx, name, "http://127.0.0.1:1", "http://127.0.0.1:2", "scope", "http://127.0.0.1:0/cb"); err != nil {
			t.Fatal(err)
		}
		if err := a.host.Show(ctx, name); err != nil {
			t.Fatal(err)
		}
	}
	shared("default")
	if s := do("get_device_bridge_status", "{}").(devicebridge.Status); s.PhonesEnabled || s.SerialEnabled || s.BrowsersEnabled || a.bridge.Shares() {
		t.Errorf("shares from the start: %+v", s)
	}
	do("set_device_bridge_enabled", `{"enabled":true}`)
	open("team")
	shared("default")
	do("set_device_bridge_enabled", `{"enabled":false}`)
	shared("default")
	do("set_device_bridge_enabled", `{"enabled":true}`)
	shared("team")
	open("other")
	shared("team")
	// Neither turning serial ports off nor the switch of one device moves them; on does.
	do("set_device_kind_enabled", `{"kind":"serial","enabled":false}`)
	shared("team")
	do("set_device_kind_enabled", `{"kind":"serial","enabled":true}`)
	shared("other")
	if err := a.host.Show(ctx, "team"); err != nil {
		t.Fatal(err)
	}
	do("set_device_kind_enabled", `{"kind":"adb","enabled":true}`)
	shared("team")
	b := bridgeFort{app: a}
	if b.load(); b.get() != "team" {
		t.Errorf("after a restart: %s", b.get())
	}
	// A later fort of the same name doesn't get the phones.
	a.ready.Store(true)
	defer a.ready.Store(false)
	if err := a.host.ForgetSignIn(ctx, "team"); err != nil {
		t.Fatal(err)
	}
	shared("default")
	if do("get_device_bridge_status", "{}").(devicebridge.Status).Enabled {
		t.Error("still shared")
	}
}

// Browsers of a fort that was removed wait until the user shares them again.
func TestBrowsersOfARemovedFort(t *testing.T) {
	if !hasDeviceBridge {
		t.Skip("no device bridge here")
	}
	a := parts(t)
	ctx := context.Background()
	do := func(command, args string) devicebridge.Status {
		t.Helper()
		got, err := a.answer(ctx, command, json.RawMessage(args))
		if err != nil {
			t.Fatalf("%s: %v", command, err)
		}
		return got.(devicebridge.Status)
	}
	for _, name := range []string{"default", "other", "team"} {
		if err := a.host.SaveSignIn(ctx, name, "http://127.0.0.1:1", "http://127.0.0.1:2", "scope", "http://127.0.0.1:0/cb"); err != nil {
			t.Fatal(err)
		}
		if err := a.host.Show(ctx, name); err != nil {
			t.Fatal(err)
		}
	}
	grant, err := a.browsers.isolated.Grants.Create(ctx, browserbridge.NewGrant{Origins: []string{"https://shop.example"}, Control: browserbridge.UntilRevoked()})
	if err != nil {
		t.Fatal(err)
	}
	if a.bridge.Shares() {
		t.Fatal("a browser that the user didn't turn on is shared")
	}
	a.shareIsolated(grant.ID)
	do("set_device_bridge_enabled", `{"enabled":true}`)
	if s := do("set_device_bridge_enabled", `{"enabled":false}`); s.Fort != "team" || !a.bridge.Shares() {
		t.Fatalf("%+v", s)
	}
	a.ready.Store(true)
	defer a.ready.Store(false)
	if err := a.host.ForgetSignIn(ctx, "team"); err != nil {
		t.Fatal(err)
	}
	if s := do("get_device_bridge_status", "{}"); s.Fort != "default" || a.bridge.Shares() {
		t.Fatalf("still shared: %+v", s)
	}
	// Turned on again, it is for the fort that is shown.
	if err := a.host.Show(ctx, "other"); err != nil {
		t.Fatal(err)
	}
	a.work.Go(func() { a.bridge.Run(a.ctx) })
	args := `{"localId":"` + devicebridge.BrowserLocalID(grant.ID) + `","enabled":true}`
	for deadline := time.Now().Add(5 * time.Second); len(do("get_device_bridge_status", "{}").Devices) == 0; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the browser that is off isn't listed")
		}
	}
	if s := do("set_device_sharing_enabled", args); s.Fort != "other" || !s.Devices[0].Enabled || s.Enabled {
		t.Errorf("%+v", s)
	}
	// While something is shared, the switch of a browser moves nothing.
	if err := a.host.Show(ctx, "default"); err != nil {
		t.Fatal(err)
	}
	do("set_device_kind_enabled", `{"kind":"serial","enabled":true}`)
	if err := a.host.Show(ctx, "other"); err != nil {
		t.Fatal(err)
	}
	do("set_device_sharing_enabled", strings.Replace(args, "true", "false", 1))
	if s := do("set_device_sharing_enabled", args); s.Fort != "default" {
		t.Errorf("moved to %q", s.Fort)
	}
}

// A new browser or shared tab is for the fort that is shown when nothing else is shared, as
// after its fort was removed, and otherwise for the fort of the other devices.
func TestNewBrowsersAfterARemovedFort(t *testing.T) {
	if !hasIsolatedBrowsers {
		t.Skip("no isolated browsers here")
	}
	for name, add := range map[string]func(*testing.T, *app){
		"isolated": func(t *testing.T, a *app) {
			s := &browserSetup{grants: a.browsers.isolated.Grants, now: time.Now, adding: a.beforeNewBrowser, created: a.shareIsolated, close: func() {}}
			if _, err := s.invoke(t.Context(), "new_browser_create", json.RawMessage(`{"any_website":true,"term":"until_revoked"}`)); err != nil {
				t.Fatal(err)
			}
		},
		"tab": func(_ *testing.T, a *app) {
			(&extension{tabs: a.browsers.tabs}).Shared(nativemessaging.Share{ShareID: "s1", TargetOrigin: "https://shop.example"})
		},
	} {
		t.Run(name, func(t *testing.T) {
			a := parts(t)
			ctx := t.Context()
			show := func(fort string) {
				t.Helper()
				if err := a.host.Show(ctx, fort); err != nil {
					t.Fatal(err)
				}
			}
			for _, fort := range []string{"default", "other", "team"} {
				if err := a.host.SaveSignIn(ctx, fort, "http://127.0.0.1:1", "http://127.0.0.1:2", "scope", "http://127.0.0.1:0/cb"); err != nil {
					t.Fatal(err)
				}
			}
			show("team")
			if _, err := a.answer(ctx, "set_device_bridge_enabled", json.RawMessage(`{"enabled":true}`)); err != nil {
				t.Fatal(err)
			}
			a.ready.Store(true)
			defer a.ready.Store(false)
			if err := a.host.ForgetSignIn(ctx, "team"); err != nil {
				t.Fatal(err)
			}
			show("other")
			if got := a.bridgeFort.get(); got != "default" || a.bridge.Shares() {
				t.Fatalf("after the removal: %q, shares %t", got, a.bridge.Shares())
			}
			add(t, a)
			if got := a.bridgeFort.get(); got != "other" || !a.bridge.Shares() {
				t.Errorf("the new browser is for %q, shares %t", got, a.bridge.Shares())
			}
			// That one is shared now, so the next doesn't take it to another fort.
			show("default")
			add(t, a)
			if got := a.bridgeFort.get(); got != "other" {
				t.Errorf("moved to %q", got)
			}
		})
	}
}

func TestTitleNamesTheFort(t *testing.T) {
	a := parts(t)
	if got := a.title(); got != "WorkFort" {
		t.Errorf("without a fort: %q", got)
	}
	if err := a.host.SaveSignIn(context.Background(), "default", "http://fort.example", "http://fort.example", "scope", "http://127.0.0.1:0/cb"); err != nil {
		t.Fatal(err)
	}
	if got := a.title(); got != "fort.example - WorkFort" {
		t.Errorf("got %q", got)
	}
}

func TestLocalSignIn(t *testing.T) {
	a := parts(t)
	ctx := context.Background()
	if _, err := a.host.Bearer(ctx, "local", "Local WorkFort"); err == nil || err.Error() != "sign in to Local WorkFort first" {
		t.Errorf("no sign-in: %v", err)
	}
	if err := a.host.SaveSignIn(ctx, "local", "javascript:x", "http://127.0.0.1:1", "c", "r"); err == nil {
		t.Error("took a bad address")
	}
	if err := a.host.SaveSignIn(ctx, "local", "http://127.0.0.1:17000/", "http://127.0.0.1:17001", "scope", "http://127.0.0.1:0/cb"); err != nil {
		t.Fatal(err)
	}
	if got := a.host.SignedInForts(ctx, "local"); len(got) != 0 {
		t.Errorf("signed in without a session: %q", got)
	}
	if err := a.host.ForgetSignIn(ctx, "local"); err != nil {
		t.Error(err)
	}
}
