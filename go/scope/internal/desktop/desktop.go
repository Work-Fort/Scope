// SPDX-License-Identifier: Apache-2.0

// Package desktop is the desktop app around the page: the tray icon and its menu,
// background mode, the preferences and state files in the config directory, the
// log file, and the rule that WorkFort runs once.
//
// Closing the window hides it when the user turned on "Keep running in the tray"
// or WorkFort was started with --background. Without a tray icon closing always
// quits, so that there is a way back to the window.
package desktop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"slices"
	"sync"
	"syscall"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop/internal/kit"
)

// ShowFlag shows the window of a --background start: the restart of a service
// whose window was open brings the window back.
const ShowFlag = "--show"

const (
	// openSettingsEvent names a tab of Settings ("about"), or null for General.
	openSettingsEvent = "workfort://open-settings"
	phoneRequestEvent = "workfort://device-bridge-request"

	refreshInterval = 10 * time.Second
	phoneTimeout    = 30 * time.Second
)

// LaunchedInBackground: the command line asks for a start hidden in the tray.
func LaunchedInBackground(args []string) bool {
	return slices.Contains(args, "--background") || slices.Contains(args, "--minimized")
}

// Window is the main window. Its methods are called from any goroutine but the
// main thread's, so they may wait for that.
type Window interface {
	// Visible: on screen or minimized, not hidden in the tray.
	Visible() bool
	Minimized() bool
	Focused() bool
	// Show unminimizes, shows and focuses it.
	Show()
	Hide()
	// Reload loads the page again without its help: it may hang.
	Reload() error
}

// Bridge lends attached phones.
type Bridge interface {
	TrayStatus() BridgeStatus
	SetEnabled(bool) error
	TakeBack(ctx context.Context, localID string) error
	Extend(ctx context.Context, localID string, by time.Duration) error
}

// Options of a Desktop. ConfigDir, DataDir, Window, Emit and Quit are required.
type Options struct {
	ConfigDir string // of the preferences
	DataDir   string // of the last location
	LogFile   string // "" without one
	Args      []string
	Window    Window
	// Emit hands an event to the page.
	Emit func(event string, detail any)
	// Quit ends WorkFort. It must not wait for this package.
	Quit func()
	// Forts are the names of those the user is signed in to; nil is fine.
	Forts func() []string
	// Bridge may be nil: the menu then has no phones.
	Bridge Bridge
	// Restart starts the updated program; CheckBinary looks for one.
	// See the update package; nil is fine.
	Restart     func() error
	CheckBinary func()
	// OpenSudo shows the open sudo requests, in the approver's own window.
	OpenSudo func()
}

// icon is the tray icon. Its methods aren't called at the same time.
type icon interface {
	// start is called on the main thread; the others are not.
	start(selected func(id string), tapped func()) error
	render([]Item)
	stop()
}

type Desktop struct {
	o          Options
	background bool
	icon       icon
	dirty      chan struct{}

	mu      sync.Mutex
	prefs   Prefs
	tray    bool
	update  string
	restart bool
	sudo    bool
	open    int
}

func New(o Options) *Desktop {
	return &Desktop{o: o, background: LaunchedInBackground(o.Args), icon: newIcon(),
		dirty: make(chan struct{}, 1), prefs: ReadPrefs(o.ConfigDir)}
}

// StartTray shows the icon. Call it once, before the window is made (StartHidden
// depends on it), on the main thread:
//   - macOS: NSApplication must exist. The icon doesn't take its delegate.
//   - Windows: that thread's message loop also serves the icon's window.
//   - Linux: any thread; the icon is a D-Bus service.
//
// After an error WorkFort runs without an icon, and closing the window quits.
func (d *Desktop) StartTray() error {
	if err := d.icon.start(d.selected, func() { go d.toggle() }); err != nil {
		return err
	}
	d.mu.Lock()
	d.tray = true
	d.mu.Unlock()
	d.Refresh()
	return nil
}

// StopTray takes the icon away. Call it on the main thread after its loop and Run
// ended, before the program exits or starts another.
func (d *Desktop) StopTray() {
	if d.trayReady() {
		d.icon.stop()
	}
}

// Run keeps the menu up to date until ctx ends. SIGTERM (systemctl --user stop,
// the end of the session) quits as the menu does, so that everything is cleaned up.
func (d *Desktop) Run(ctx context.Context) {
	term := make(chan os.Signal, 1)
	signal.Notify(term, syscall.SIGTERM)
	defer signal.Stop(term)
	d.run(ctx, term)
}

func (d *Desktop) run(ctx context.Context, term <-chan os.Signal) {
	tick := time.NewTicker(refreshInterval)
	defer tick.Stop()
	for {
		// Only here: on macOS and Windows the icon waits for the main thread, which
		// must therefore never wait for the icon.
		if d.trayReady() {
			d.icon.render(d.state().menu())
		}
		select {
		case <-ctx.Done():
			return
		case <-term:
			slog.Info("SIGTERM: quitting")
			d.o.Quit()
		case <-tick.C:
		case <-d.dirty:
		}
	}
}

// Refresh draws the menu again soon, e.g. after a change of the device bridge.
func (d *Desktop) Refresh() {
	select {
	case d.dirty <- struct{}{}:
	default:
	}
}

func (d *Desktop) state() menuState {
	s := menuState{visible: d.o.Window.Visible()}
	if d.o.Forts != nil {
		s.forts = d.o.Forts()
	}
	if d.o.Bridge != nil {
		b := d.o.Bridge.TrayStatus()
		s.bridge = &b
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	s.loanMinutes, s.update, s.restart = d.prefs.LoanMinutes, d.update, d.restart
	s.sudo, s.sudoOpen = d.sudo, d.open
	return s
}

func (d *Desktop) change(f func()) {
	d.mu.Lock()
	f()
	d.mu.Unlock()
	d.Refresh()
}

// SetUpdate shows "Update available (version)…"; "" removes it.
func (d *Desktop) SetUpdate(version string) { d.change(func() { d.update = version }) }

// SetRestart shows "Restart WorkFort (updated)", or removes it.
func (d *Desktop) SetRestart(show bool) { d.change(func() { d.restart = show }) }

// SetSudo shows "Sudo Requests (open)…" while there are requests or notices.
func (d *Desktop) SetSudo(open, notices int) {
	d.change(func() { d.sudo, d.open = open+notices > 0, open })
}

func (d *Desktop) trayReady() bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.tray
}

// StartHidden: the main window starts hidden in the tray, without the focus.
func (d *Desktop) StartHidden() bool {
	return d.background && !slices.Contains(d.o.Args, ShowFlag) && d.trayReady()
}

// OnCloseRequested: the user closes the window. The caller hides it, or quits.
// It may be called on the main thread.
func (d *Desktop) OnCloseRequested() (hide bool) {
	d.mu.Lock()
	hide = closeHides(d.prefs.CloseToTray, d.background, d.tray)
	d.mu.Unlock()
	d.Refresh()
	return hide
}

func closeHides(closeToTray, background, tray bool) bool { return tray && (closeToTray || background) }

// toggleHides: a window that the user looks at hides; a hidden, minimized or
// covered one comes to the front.
func toggleHides(visible, minimized, focused bool) bool { return visible && !minimized && focused }

// OnSecondInstance takes the arguments of a second start (see Acquire). It shows
// this one's window, unless that start was one for the background.
func (d *Desktop) OnSecondInstance(args []string) {
	if !LaunchedInBackground(args) {
		d.ShowMain()
	}
}

// ShowMain brings the window to the front. Not on the main thread.
func (d *Desktop) ShowMain() {
	d.o.Window.Show()
	d.Refresh()
	if d.o.CheckBinary != nil {
		d.o.CheckBinary()
	}
}

func (d *Desktop) toggle() {
	w := d.o.Window
	if toggleHides(w.Visible(), w.Minimized(), w.Focused()) {
		w.Hide()
		d.Refresh()
		return
	}
	d.ShowMain()
}

// selected runs an item of the menu, on a goroutine of its own.
func (d *Desktop) selected(id string) {
	switch id {
	case menuToggle:
		d.toggle()
	case menuSettings:
		d.ShowMain()
		d.o.Emit(openSettingsEvent, nil)
	case menuUpdate:
		d.ShowMain()
		d.o.Emit(openSettingsEvent, "about")
	case menuReload:
		slog.Info("reloading the WorkFort window from the tray")
		if err := d.o.Window.Reload(); err != nil {
			slog.Warn("cannot reload the WorkFort window", "error", err)
		}
	case menuDeviceToggle:
		if b := d.o.Bridge; b != nil {
			if err := b.SetEnabled(!b.TrayStatus().Enabled); err != nil {
				slog.Warn("cannot save the device bridge setting", "error", err)
			}
		}
		d.Refresh()
	case menuRestart:
		if d.o.Restart == nil {
			return
		}
		if err := d.o.Restart(); err != nil {
			slog.Warn("tray restart", "error", err)
			if d.o.CheckBinary != nil {
				d.o.CheckBinary() // the file is gone again: takes the item away
			}
		}
	case menuSudo:
		if d.o.OpenSudo != nil {
			d.o.OpenSudo()
		}
	case menuQuit:
		d.o.Quit()
	default:
		if action, localID, ok := parsePhoneItem(id); ok {
			d.phone(action, localID)
		}
	}
}

// phoneRequest is the detail of phoneRequestEvent.
type phoneRequest struct {
	Action  string `json:"action"` // lend, extend or failed
	LocalID string `json:"local_id,omitempty"`
	Message string `json:"message,omitempty"`
}

// phone: Lend to… and Extend… go on in the window; the others work here, also
// while the window is hidden.
func (d *Desktop) phone(action, localID string) {
	if action == phoneLend || action == phoneExtend {
		d.ask(phoneRequest{Action: action, LocalID: localID})
		return
	}
	if d.o.Bridge == nil {
		return
	}
	// Read now: the phone may have changed since the menu was drawn.
	phones := d.o.Bridge.TrayStatus().Phones
	i := slices.IndexFunc(phones, func(p Phone) bool { return p.LocalID == localID })
	if i < 0 || !phones[i].Shared || !phones[i].Lent {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), phoneTimeout)
	defer cancel()
	var err error
	what := "take back"
	if action == phoneTakeBack {
		err = d.o.Bridge.TakeBack(ctx, localID)
	} else {
		what = "extend the loan of"
		d.mu.Lock()
		by := time.Duration(d.prefs.LoanMinutes) * time.Minute
		d.mu.Unlock()
		err = d.o.Bridge.Extend(ctx, localID, by)
	}
	if err != nil {
		d.ask(phoneRequest{Action: "failed", Message: fmt.Sprintf("Could not %s %s. %v", what, phones[i].Name, err)})
	}
	d.Refresh()
}

func (d *Desktop) ask(r phoneRequest) {
	d.ShowMain()
	d.o.Emit(phoneRequestEvent, r)
}

// Commands are what the page may call; Invoke answers them.
var Commands = []string{"desktop_prefs_get", "desktop_prefs_set", "set_default_loan_minutes",
	"get_log_file", "get_last_location", "set_last_location"}

// prefsView is what Settings > General shows.
type prefsView struct {
	CloseToTray bool `json:"close_to_tray"`
	// Background: closing hides to the tray whatever CloseToTray says.
	Background bool `json:"background"`
	// Tray: there is an icon; without one closing always quits.
	Tray bool `json:"tray"`
}

func (d *Desktop) Invoke(_ context.Context, command string, args json.RawMessage) (any, error) {
	var in struct {
		CloseToTray *bool           `json:"closeToTray"`
		Minutes     *uint32         `json:"minutes"`
		Location    json.RawMessage `json:"location"`
	}
	if err := kit.Decode(args, &in); err != nil {
		return nil, err
	}
	switch command {
	case "desktop_prefs_get":
		d.mu.Lock()
		defer d.mu.Unlock()
		return prefsView{d.prefs.CloseToTray, d.background, d.tray}, nil
	case "desktop_prefs_set":
		if in.CloseToTray == nil {
			return nil, errors.New("closeToTray is missing")
		}
		return nil, d.changePrefs(func(p *Prefs) { p.CloseToTray = *in.CloseToTray })
	case "set_default_loan_minutes":
		if in.Minutes == nil {
			return nil, errors.New("minutes is missing")
		}
		if extendLabel(*in.Minutes) == "" {
			return nil, fmt.Errorf("%d minutes is not a loan duration", *in.Minutes)
		}
		return nil, d.changePrefs(func(p *Prefs) { p.LoanMinutes = *in.Minutes })
	case "get_log_file":
		if d.o.LogFile == "" {
			return nil, nil
		}
		return d.o.LogFile, nil
	case "get_last_location":
		if at := readLocation(d.o.DataDir); at != nil {
			return at, nil
		}
		return nil, nil
	case "set_last_location":
		return nil, writeLocation(d.o.DataDir, in.Location)
	}
	return nil, errors.New("unknown command")
}

// changePrefs saves the change; a failed save changes nothing.
func (d *Desktop) changePrefs(f func(*Prefs)) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	next := d.prefs
	f(&next)
	if next == d.prefs {
		return nil
	}
	if err := writePrefs(d.o.ConfigDir, next); err != nil {
		return err
	}
	d.prefs = next
	d.Refresh()
	return nil
}
