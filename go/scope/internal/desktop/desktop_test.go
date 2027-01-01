// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"image/png"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

type fakeWindow struct{ visible, minimized, focused bool }

func (w *fakeWindow) Visible() bool   { return w.visible }
func (w *fakeWindow) Minimized() bool { return w.minimized }
func (w *fakeWindow) Focused() bool   { return w.focused }
func (w *fakeWindow) Show()           { w.visible, w.minimized, w.focused = true, false, true }
func (w *fakeWindow) Hide()           { w.visible, w.focused = false, false }
func (w *fakeWindow) Reload() error   { return nil }

// sharedWindow is one that the user shows while the menu is drawn.
type sharedWindow struct {
	fakeWindow
	shown atomic.Bool
}

func (w *sharedWindow) Visible() bool { return w.shown.Load() }

type fakeIcon struct {
	mu   sync.Mutex
	menu []Item
	err  error
}

func (i *fakeIcon) start(func(string), func()) error { return i.err }
func (i *fakeIcon) render(m []Item)                  { i.mu.Lock(); i.menu = m; i.mu.Unlock() }
func (i *fakeIcon) stop()                            {}

type fakeBridge struct {
	BridgeStatus
	calls []string
	err   error
}

func (b *fakeBridge) TrayStatus() BridgeStatus { return b.BridgeStatus }
func (b *fakeBridge) SetEnabled(on bool) error { b.Enabled = on; return nil }
func (b *fakeBridge) Disconnect(_ context.Context, id string) error {
	b.calls = append(b.calls, "disconnect "+id)
	return b.err
}

type rig struct {
	*Desktop
	window *fakeWindow
	icon   *fakeIcon
	bridge *fakeBridge
	events []string
	quits  int
}

func newRig(t *testing.T, args ...string) *rig {
	dir := t.TempDir()
	r := &rig{window: &fakeWindow{}, icon: &fakeIcon{}, bridge: &fakeBridge{}}
	r.Desktop = New(Options{ConfigDir: dir, DataDir: dir, Args: args, Window: r.window, Bridge: r.bridge,
		Emit: func(event string, detail any) {
			data, _ := json.Marshal(detail)
			r.events = append(r.events, event+" "+string(data))
		},
		Quit: func() { r.quits++ }})
	r.Desktop.icon = r.icon
	return r
}

func (r *rig) call(t *testing.T, command, args string) string {
	t.Helper()
	v, err := r.Invoke(t.Context(), command, json.RawMessage(args))
	if err != nil {
		return "error: " + err.Error()
	}
	data, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestBackgroundFlags(t *testing.T) {
	for args, want := range map[string]bool{"--background": true, "x --minimized": true, "": false, "--background=no background": false} {
		if LaunchedInBackground(strings.Fields(args)) != want {
			t.Errorf("%q", args)
		}
	}
}

func TestClosingHidesOnlyWithATrayAndAReason(t *testing.T) {
	r := newRig(t, "--background")
	if r.StartHidden() || r.OnCloseRequested() {
		t.Error("hidden without a tray icon")
	}
	r.icon.err = errors.New("no bus")
	if r.StartTray() == nil || r.OnCloseRequested() {
		t.Error("a failed icon is none")
	}
	r.icon.err = nil
	if err := r.StartTray(); err != nil || !r.StartHidden() || !r.OnCloseRequested() {
		t.Error("a background start hides", err)
	}
	if r = newRig(t, "--background", ShowFlag); r.StartTray() != nil || r.StartHidden() || !r.OnCloseRequested() {
		t.Error("--show shows the window of a background start, which still closes to the tray")
	}
	r = newRig(t)
	r.StartTray()
	if r.StartHidden() || r.OnCloseRequested() {
		t.Error("closing quits by default")
	}
	r.call(t, "desktop_prefs_set", `{"closeToTray":true}`)
	if r.StartHidden() || !r.OnCloseRequested() {
		t.Error("closing hides when the user wants that")
	}
	if got := r.call(t, "desktop_prefs_get", ""); got != `{"close_to_tray":true,"background":false,"tray":true}` {
		t.Error(got)
	}
}

func TestToggleHidesOnlyAWindowInUse(t *testing.T) {
	r := newRig(t)
	r.toggle()
	if !r.window.visible {
		t.Error("hidden: shows")
	}
	r.window.focused = false
	r.toggle()
	if !r.window.focused {
		t.Error("covered: comes to the front")
	}
	r.window.minimized = true
	r.toggle()
	if r.window.minimized || !r.window.visible {
		t.Error("minimized: shows")
	}
	r.toggle()
	if r.window.visible {
		t.Error("in use: hides")
	}
	r.OnSecondInstance([]string{"--background"})
	if r.window.visible {
		t.Error("a second background start shows nothing")
	}
	r.OnSecondInstance(nil)
	if !r.window.visible {
		t.Error("a second start shows the window")
	}
}

// text writes a menu on lines, submenus indented and disabled items in brackets.
func text(menu []Item, indent string) string {
	var b strings.Builder
	for _, i := range menu {
		title := i.Title
		if i.separator() {
			title = "-"
		} else if i.Disabled {
			title = "[" + title + "]"
		}
		b.WriteString(indent + title + "\n" + text(i.Items, indent+"  "))
	}
	return b.String()
}

func TestMenu(t *testing.T) {
	bridge := &BridgeStatus{}
	s := menuState{bridge: bridge}
	check := func(want string) {
		t.Helper()
		if got := text(s.menu(), ""); got != want {
			t.Errorf("got:\n%s\nwant:\n%s", got, want)
		}
	}
	check(`Show WorkFort
-
[Not signed in to a fort]
[Phone & serial sharing: off]
Turn On Phone & Serial Sharing
-
Open Settings…
Reload window
Quit WorkFort
`)
	bridge.Enabled = true
	bridge.Phones = []Phone{
		{LocalID: "usb:A", Name: "Pixel 5", Label: "Pixel 5: in use by scope-lead", Shared: true, InUse: true},
		{LocalID: "usb:B", Label: "Pixel 5: ready", Note: "busy", Shared: true},
		{LocalID: "usb:C", Label: "Pixel 5: not shared"},
		{LocalID: "usb:D", Label: "Pixel 6: not shared", Note: "unauthorized"},
		{LocalID: "usb:E", Label: "Pixel 7: in use by local containers", InUse: true},
	}
	s.visible, s.forts = true, []string{"home", "home"}
	s.update, s.restart, s.sudo, s.sudoOpen = "v0.46.0", true, true, 2
	check(`Hide WorkFort
-
[Fort: home · signed in]
Pixel 5: in use by scope-lead
  Edit access…
  Disconnect
Pixel 5: ready
  [busy]
  Edit access…
Pixel 5: not shared
  [Not connected to the fort]
Pixel 6: not shared
  [unauthorized]
Pixel 7: in use by local containers
  Disconnect
Turn Off Phone & Serial Sharing
-
Update available (v0.46.0)…
Restart WorkFort (updated)
Sudo Requests (2)…
Open Settings…
Reload window
Quit WorkFort
`)
	s = menuState{bridge: &BridgeStatus{Enabled: true}, forts: []string{"work", "home"}, sudo: true}
	check(`Show WorkFort
-
[Forts: 2 signed in]
[Phone & serial sharing: no phone attached]
Turn Off Phone & Serial Sharing
-
Sudo Requests…
Open Settings…
Reload window
Quit WorkFort
`)
}

// Who may use a device is a standing choice: the tray lends nothing for a time.
func TestTheTrayHasNoTimedLoans(t *testing.T) {
	menu := text(menuState{bridge: &BridgeStatus{Enabled: true, Phones: []Phone{
		{LocalID: "usb:A", Label: "Pixel 5: in use by scope-lead", Shared: true, InUse: true},
		{LocalID: "usb:B", Label: "Pixel 8: ready", Shared: true},
	}}}.menu(), "")
	for _, gone := range []string{"Lend", "Extend", "Take Back", "until"} {
		if strings.Contains(menu, gone) {
			t.Errorf("%q is in the menu:\n%s", gone, menu)
		}
	}
	if strings.Count(menu, "Edit access…") != 2 || strings.Count(menu, "Disconnect") != 1 {
		t.Errorf("got:\n%s", menu)
	}
	if slices.Contains(Commands, "set_default_loan_minutes") {
		t.Error("the page can still set a loan duration")
	}
}

func TestAMenuOfTheSameShapeKeepsItsItems(t *testing.T) {
	s := menuState{bridge: &BridgeStatus{Enabled: true, Phones: []Phone{{LocalID: "a", Shared: true, InUse: true}}}}
	before := s.menu()
	s.visible, s.forts = true, []string{"x"}
	if !sameShape(before, s.menu()) {
		t.Error("only texts changed")
	}
	s.bridge = &BridgeStatus{Enabled: true, Phones: []Phone{{LocalID: "a", Shared: true}}}
	if sameShape(before, s.menu()) {
		t.Error("a submenu changed")
	}
	before = s.menu()
	s.update = "v1.0.0"
	if sameShape(before, s.menu()) {
		t.Error("an item came")
	}
}

func TestPhoneItemIDs(t *testing.T) {
	if action, id, ok := parsePhoneItem("tray-phone:disconnect:usb:A:1"); !ok || action != phoneDisconnect || id != "usb:A:1" {
		t.Error(action, id, ok)
	}
	for _, id := range []string{menuDeviceToggle, "tray-phone:sell:usb:A", "tray-phone::usb:A", "tray-phone:access",
		"tray-phone:lend:usb:A", "tray-phone:extend:usb:A", "tray-phone:extend-default:usb:A"} {
		if _, _, ok := parsePhoneItem(id); ok {
			t.Errorf("%q was taken", id)
		}
	}
}

func TestMenuItemsAct(t *testing.T) {
	r := newRig(t)
	r.bridge.Phones = []Phone{{LocalID: "usb:A", Name: "Pixel 5", Shared: true, InUse: true}, {LocalID: "usb:B", Shared: true}}
	restarts, checks, sudos := 0, 0, 0
	r.o.Restart = func() error { restarts++; return errors.New("gone") }
	r.o.CheckBinary = func() { checks++ }
	r.o.OpenSudo = func() { sudos++ }
	for _, id := range []string{menuSettings, menuUpdate, "tray-phone:access:usb:B",
		"tray-phone:disconnect:usb:A", "tray-phone:disconnect:usb:B", "tray-phone:disconnect:gone"} {
		r.selected(id)
	}
	r.bridge.err = errors.New("Nexus says no.")
	r.selected("tray-phone:disconnect:usb:A")
	if want := []string{
		openSettingsEvent + ` null`, openSettingsEvent + ` "about"`,
		openSettingsEvent + ` {"device":"usb:B"}`, // Edit access…
		phoneRequestEvent + ` {"action":"failed","message":"Could not disconnect Pixel 5. Nexus says no."}`,
	}; !slices.Equal(r.events, want) {
		t.Errorf("events: %q", r.events)
	}
	if want := []string{"disconnect usb:A", "disconnect usb:A"}; !slices.Equal(r.bridge.calls, want) {
		t.Errorf("calls: %q", r.bridge.calls)
	}
	checks = 0
	for _, id := range []string{menuRestart, menuSudo, menuDeviceToggle, menuReload, menuQuit} {
		r.selected(id)
	}
	if restarts != 1 || checks != 1 || sudos != 1 || !r.bridge.Enabled || r.quits != 1 {
		t.Error(restarts, checks, sudos, r.bridge.Enabled, r.quits)
	}
}

func TestRunDrawsChanges(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		r := newRig(t)
		window := &sharedWindow{}
		r.o.Window = window
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan struct{})
		term := make(chan os.Signal)
		go func() { r.run(ctx, term); close(done) }()
		shown := func() string {
			synctest.Wait()
			r.icon.mu.Lock()
			defer r.icon.mu.Unlock()
			return text(r.icon.menu, "")
		}
		if shown() != "" {
			t.Error("drawn without an icon")
		}
		r.StartTray()
		if !strings.HasPrefix(shown(), "Show WorkFort") {
			t.Error("not drawn")
		}
		r.SetUpdate("v2.0.0")
		r.SetRestart(true)
		r.SetSudo(0, 1)
		if got := shown(); !strings.Contains(got, "Update available (v2.0.0)…\nRestart WorkFort (updated)\nSudo Requests…\nOpen") {
			t.Error(got)
		}
		r.SetUpdate("")
		r.SetRestart(false)
		r.SetSudo(0, 0)
		if got := shown(); strings.Contains(got, "pdate") || strings.Contains(got, "Sudo") {
			t.Error(got)
		}
		window.shown.Store(true)
		time.Sleep(refreshInterval)
		if !strings.HasPrefix(shown(), "Hide WorkFort") {
			t.Error("the menu doesn't follow the window")
		}
		term <- os.Interrupt
		synctest.Wait()
		if r.quits != 1 {
			t.Error("a signal quits")
		}
		cancel()
		<-done
	})
}

func TestPrefs(t *testing.T) {
	r := newRig(t)
	dir := r.o.ConfigDir
	file := filepath.Join(dir, prefsFile)
	r.call(t, "desktop_prefs_set", `{"closeToTray":false}`)
	if _, err := os.Stat(file); err == nil {
		t.Error("nothing changed, but written")
	}
	r.call(t, "desktop_prefs_set", `{"closeToTray":true}`)
	data, _ := os.ReadFile(file)
	if string(data) != "{\n  \"close_to_tray\": true\n}" {
		t.Errorf("%s", data)
	}
	for data, want := range map[string]Prefs{
		`{"close_to_tray":true}`:                   {true},
		`{"close_to_tray":true,"loan_minutes":30}`: {true}, // from when loans had a duration
		`not json`:              {false},
		`{"close_to_tray":"x"}`: {false},
	} {
		os.WriteFile(file, []byte(data), 0o600)
		if got := ReadPrefs(dir); got != want {
			t.Errorf("%s: %+v", data, got)
		}
	}
	for _, args := range []string{"", "{}", `{"closeToTray":null}`, `[1]`} {
		if got := r.call(t, "desktop_prefs_set", args); !strings.HasPrefix(got, "error") {
			t.Errorf("%q was taken", args)
		}
	}
	// A save that fails changes nothing.
	r.o.ConfigDir = file
	if got := r.call(t, "desktop_prefs_set", `{"closeToTray":false}`); !strings.HasPrefix(got, "error") {
		t.Error(got)
	}
	if got := r.call(t, "desktop_prefs_get", ""); !strings.Contains(got, `"close_to_tray":true`) {
		t.Error(got)
	}
}

func TestLastLocation(t *testing.T) {
	r := newRig(t)
	r.o.DataDir = filepath.Join(r.o.DataDir, "a", "b")
	file := filepath.Join(r.o.DataDir, locationFile)
	if got := r.call(t, "get_last_location", ""); got != "null" {
		t.Error(got)
	}
	for _, fort := range []string{"home", "work"} {
		// A crash left a part of an earlier write.
		os.WriteFile(file+".tmp", []byte(`{"vers`), 0o600)
		want := `{"version":1,"lastFort":"` + fort + `"}`
		if got := r.call(t, "set_last_location", `{"location": `+want+`}`); got != "null" {
			t.Error(got)
		}
		if got := r.call(t, "get_last_location", ""); got != want {
			t.Error(got)
		}
	}
	if _, err := os.Stat(file + ".tmp"); err == nil {
		t.Error("a temporary file is left")
	}
	for _, bad := range []string{`{}`, `{"location":"x"}`, `{"location":null}`, `{"location":{"big":"` + strings.Repeat("x", maxLocation) + `"}}`} {
		if got := r.call(t, "set_last_location", bad); !strings.HasPrefix(got, "error") {
			t.Errorf("%.40s was taken", bad)
		}
	}
	for _, bad := range []string{`{not json`, `[1,2]`, `{"big":"` + strings.Repeat("x", maxLocation) + `"}`} {
		os.WriteFile(file, []byte(bad), 0o600)
		if got := r.call(t, "get_last_location", ""); got != "null" {
			t.Errorf("%.40s was read", bad)
		}
	}
}

func TestWindowState(t *testing.T) {
	dir := t.TempDir()
	at := func(x, y int) WindowState { return WindowState{Width: 800, Height: 700, X: &x, Y: &y, Maximized: true} }
	if s := LoadWindowState(dir, nil); s.Width != DefaultWidth || s.Height != DefaultHeight || s.X != nil || s.Maximized {
		t.Errorf("%+v", s)
	}
	if err := SaveWindowState(dir, at(-900, 20)); err != nil {
		t.Fatal(err)
	}
	left, right := Rect{-1920, 0, 1920, 1080}, Rect{0, 0, 1920, 1080}
	if s := LoadWindowState(dir, []Rect{left, right}); s.X == nil || *s.X != -900 || *s.Y != 20 || s.Width != 800 || !s.Maximized {
		t.Errorf("%+v", s)
	}
	if s := LoadWindowState(dir, []Rect{right}); s.X != nil || s.Width != 800 {
		t.Errorf("its screen is gone: %+v", s)
	}
	for _, p := range [][2]int{{1900, 0}, {0, -10}, {0, 1070}, {1 << 40, 0}} {
		if s := at(p[0], p[1]).Clamp([]Rect{right}); s.X != nil || s.Y != nil {
			t.Errorf("%v can't be reached", p)
		}
	}
	if s := (WindowState{Width: 1, Height: 1 << 40}).Clamp(nil); s.Width != MinWidth || s.Height != maxExtent {
		t.Errorf("%+v", s)
	}
	os.WriteFile(filepath.Join(dir, windowFile), []byte(`{"width":900,"height":"x"}`), 0o600)
	if s := LoadWindowState(dir, nil); s.Width != DefaultWidth {
		t.Errorf("%+v", s)
	}
}

func TestLogRotates(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "logs")
	l, err := OpenLog(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	log := l.Logger()
	log.Debug("too much detail")
	log.Warn("endpoint stalled")
	data, _ := os.ReadFile(l.Path())
	if !bytes.Contains(data, []byte("endpoint stalled")) || bytes.Contains(data, []byte("detail")) {
		t.Errorf("%s", data)
	}
	for range keepLogs + 2 {
		l.Write(bytes.Repeat([]byte("x"), maxLogSize))
	}
	log.Info("after rotation")
	if data, _ = os.ReadFile(l.Path()); !bytes.Contains(data, []byte("after rotation")) || len(data) > 1000 {
		t.Errorf("%d bytes", len(data))
	}
	if files, _ := os.ReadDir(dir); len(files) != keepLogs+1 {
		t.Errorf("%d files", len(files))
	}
	if _, err := OpenLog(filepath.Join(l.Path(), "logs")); err == nil {
		t.Error("an unusable directory must be an error")
	}
}

func TestIcons(t *testing.T) {
	for _, data := range [][]byte{regularPNG, templatePNG} {
		img, err := png.Decode(bytes.NewReader(data))
		if err != nil || img.Bounds().Dx() != 64 || img.Bounds().Dy() != 64 {
			t.Fatal("not a 64 pixel PNG", err)
		}
	}
	ico, err := icoOf(regularPNG)
	if err != nil || len(ico) != 6+16+40+64*64*4+64*8 || !bytes.HasPrefix(ico, []byte{0, 0, 1, 0, 1, 0, 64, 64}) {
		t.Error("not an icon", len(ico), err)
	}
}
