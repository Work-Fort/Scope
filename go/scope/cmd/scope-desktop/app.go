// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/browserbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/carenewal"
	"github.com/Work-Fort/Scope/go/scope/internal/clock"
	"github.com/Work-Fort/Scope/go/scope/internal/desktop"
	"github.com/Work-Fort/Scope/go/scope/internal/desktop/toast"
	"github.com/Work-Fort/Scope/go/scope/internal/desktop/update"
	"github.com/Work-Fort/Scope/go/scope/internal/devicebridge"
	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/downloads"
	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey/screen"
	"github.com/Work-Fort/Scope/go/scope/internal/host"
	"github.com/Work-Fort/Scope/go/scope/internal/local"
	"github.com/Work-Fort/Scope/go/scope/internal/local/apps"
	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
	"github.com/Work-Fort/Scope/go/scope/internal/native"
	"github.com/Work-Fort/Scope/go/scope/internal/netx"
	"github.com/Work-Fort/Scope/go/scope/internal/presence"
	"github.com/Work-Fort/Scope/go/scope/internal/providersignin"
	"github.com/Work-Fort/Scope/go/scope/internal/serialbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/server"
	"github.com/Work-Fort/Scope/go/scope/internal/sudoapproval"
	"github.com/Work-Fort/Scope/go/scope/internal/webview"
)

// clockCheck is how often a change of the system's clock format is looked for.
const clockCheck = 5 * time.Minute

// invoke answers the commands of one part of the app.
type invoke = func(ctx context.Context, command string, args json.RawMessage) (any, error)

// app holds the parts together. They know each other only through their options.
type app struct {
	at     places
	web    fs.FS
	log    *desktop.Log    // nil without a file
	ending *desktop.Ending // nil in tests
	cycle  string          // the system's clock format

	ctx    context.Context
	cancel context.CancelFunc
	work   sync.WaitGroup

	host      *host.Host
	desk      *desktop.Desktop
	toasts    *toast.Toasts
	updates   *update.Updater
	downloads *downloads.Downloads
	bridge    *devicebridge.Bridge // without hasDeviceBridge only for shells
	browsers  *browsers            // nil without hasDeviceBridge
	instance  *desktop.Instance    // nil in tests
	presence  *presence.Reporter
	local     *local.Service
	apps      *apps.Service
	sudo      atomic.Pointer[sudoapproval.Service]
	following follow
	// bridgeFort is the fort of bridge.
	bridgeFort bridgeFort
	review     review
	newBrowser newBrowser
	printers   printers
	shells     shellWindow
	request    browserRequest
	fileShare  fileShare

	ready    atomic.Bool // the parts are there
	window   atomic.Pointer[webview.Window]
	place    webview.Geometry // main thread only
	commands map[string]invoke
}

// route gives commands to one part. Every service's interface can use them, so none
// may approve, sign or return a secret: see docs/frontend/host-bridge.md.
func (a *app) route(commands []string, f invoke) {
	for _, c := range commands {
		if a.commands[c] != nil || slices.Contains(sudoapproval.ReviewCommands, c) || slices.Contains(newBrowserCommands, c) ||
			slices.Contains(browserRequestCommands, c) || slices.Contains(shareFilesCommands, c) || slices.Contains(printerWindowCommands, c) ||
			slices.Contains(shellWindowCommands, c) {
			panic("command " + c + " can't be the main page's") // a mistake in this program
		}
		a.commands[c] = f
	}
}

func (a *app) answer(ctx context.Context, command string, args json.RawMessage) (any, error) {
	f := a.commands[command]
	if f == nil || !a.ready.Load() {
		return nil, errors.New("unknown command")
	}
	return f(ctx, command, args)
}

// emit sends an event to the main page, if it is there.
func (a *app) emit(event string, detail any) {
	if w := a.window.Load(); w != nil {
		w.Send(event, detail)
	}
}

func (a *app) secondInstance(args []string) {
	if a.ready.Load() { // else its window is on its way
		a.desk.OnSecondInstance(args)
	}
}

func (a *app) start(launch *update.Launch) error {
	a.ctx, a.cancel = context.WithCancel(context.Background())
	a.commands = map[string]invoke{}
	a.review, a.newBrowser, a.printers, a.shells = review{app: a}, newBrowser{app: a}, printers{app: a}, shellWindow{app: a, openWindow: webview.Open}
	a.request.init(a)
	a.fileShare.init(a)
	paths := stack.NewLocalPaths(a.at.config)

	a.presence = presence.New(func() presence.Host { return a.host }, a.client)
	a.toasts = toast.New(toast.Options{Emit: a.emit, ShowWindow: func() { mainWindow{a}.Show() },
		Focused: func() bool { return mainWindow{a}.Focused() },
		Attention: func(on bool) {
			if w := a.window.Load(); w != nil {
				w.Attention(on)
			}
		}})
	logFile := ""
	if a.log != nil {
		logFile = a.log.Path()
	}
	var tray desktop.Bridge // nil: the menu has no phones
	if hasDeviceBridge {
		tray = phones{a}
	}
	a.desk = desktop.New(desktop.Options{ConfigDir: a.at.config, DataDir: a.at.data, LogFile: logFile, Args: os.Args[1:],
		Window: mainWindow{a}, Emit: a.emit, Quit: a.quit, Bridge: tray,
		Forts:       func() []string { names, _ := a.host.Labels(a.ctx); return names },
		Restart:     func() error { return a.updates.Restart() },
		CheckBinary: func() { a.updates.CheckBinary() },
		OpenSudo:    func() { a.sudo.Load().Open() },
	})
	a.updates = update.New(update.Options{ConfigDir: a.at.config, Version: version, Launch: launch, Emit: a.emit,
		Checked: a.presence.Wake, UpdateEntry: a.desk.SetUpdate, RestartEntry: a.desk.SetRestart,
		Visible: func() bool { return mainWindow{a}.Visible() }, Quit: a.quit})

	a.route([]string{"get_host_time_zone"}, func(context.Context, string, json.RawMessage) (any, error) { return clock.ReadZone(), nil })
	a.route([]string{"local_pick_directory"}, pickFolder)
	a.route(desktop.Commands, func(ctx context.Context, c string, args json.RawMessage) (any, error) {
		return a.desk.Invoke(ctx, c, args)
	})
	a.route(toast.Commands, a.notify)
	a.route(update.Commands, func(ctx context.Context, c string, args json.RawMessage) (any, error) {
		return a.updates.Invoke(ctx, c, args)
	})
	a.route(downloads.Commands, func(ctx context.Context, c string, args json.RawMessage) (any, error) {
		return a.downloads.Invoke(ctx, c, args)
	})
	a.route(devicebridge.Commands, func(ctx context.Context, c string, args json.RawMessage) (any, error) {
		return a.invokeBridge(ctx, c, args)
	})
	a.route(shellCommands, a.shells.invokeMain)
	if hasDeviceBridge {
		a.route(printerCommands, a.printers.invokeMain)
	}
	if hasIsolatedBrowsers {
		a.route([]string{openNewBrowser}, a.newBrowser.invokeMain)
		a.route([]string{removeBrowser}, a.removeBrowser)
	}
	a.route(local.Commands, func(ctx context.Context, c string, args json.RawMessage) (any, error) {
		return a.local.Invoke(ctx, c, args)
	})
	// An install or a download goes on when the page that asked is gone.
	a.route(apps.Commands, func(ctx context.Context, c string, args json.RawMessage) (any, error) {
		if c == "local_app_install" || c == "local_download_tools" {
			ctx = a.ctx
		}
		return a.apps.Invoke(ctx, c, args)
	})
	a.route(sudoapproval.MainCommands, func(ctx context.Context, c string, args json.RawMessage) (any, error) {
		return a.sudo.Load().InvokeMain(ctx, c, args)
	})

	signIns := providersignin.New(providersignin.Options{Browse: webview.Browse, CameBack: func() { a.desk.ShowMain() },
		Hive: func(ctx context.Context, fort, method, path string, body []byte) (int, []byte, error) {
			return a.host.CallFort(ctx, fort, "hive", method, path, body)
		}})
	// A sign-in goes on in the browser when the page that asked is gone.
	a.route(providersignin.Commands, func(_ context.Context, c string, args json.RawMessage) (any, error) {
		return signIns.Invoke(a.ctx, c, args)
	})

	// Only certificate renewals have a service. Every other hardware-key request is refused.
	renewals, err := carenewal.Open(a.ctx, carenewal.Options{Config: a.at.config, Data: a.at.data, Browse: webview.Browse,
		Forts: func(ctx context.Context) ([]host.KnownFort, error) { return a.host.KnownForts(ctx) }, Main: func() string { return a.host.Main() },
		Ask: func(ctx context.Context, fort, path string, asUser bool) (server.PylonAnswer, error) {
			return a.host.AskPylon(ctx, fort, path, asUser)
		},
		Trusted: netx.TLSConfig().RootCAs, Clock: hardwarekey.SystemClock, Screen: screen.Native{}, Busy: screen.Open, Emit: a.emit,
		Pick: func(ctx context.Context) ([]string, error) {
			return picked(ctx, carenewal.ImportTitle, webview.PickFiles)
		}})
	var keys invoke
	if err == nil {
		keys, err = hardwareKeys(a.at.data, renewals, hardwarekey.NotConnected{}, showHardwareKey)
	}
	if err != nil {
		slog.Warn("no hardware keys", "error", err)
	} else {
		a.route(hardwareKeyCommands, keys)
		a.route(carenewal.Commands, renewals.Invoke)
	}

	var names []string
	for c := range a.commands {
		names = append(names, c)
	}
	slices.Sort(names)
	h, err := native.Start(a.ctx, native.Options{
		Web: a.web, Database: a.at.database, OpenURL: webview.Browse, Commands: names, Native: a.answer,
		Secret: func(issuer string) string { return stack.ClientSecretForIssuer(paths, issuer) },
		SignedIn: func(fort string, err error) {
			detail := map[string]any{"fort": fort}
			var other *domain.OtherAccount
			if errors.As(err, &other) {
				detail["waiting"] = other.Waiting
			} else if err != nil {
				detail["error"] = err.Error()
			}
			a.emit("workfort:signed-in", detail)
		},
		FortsChanged: a.fortsChanged,
	})
	if err != nil {
		return err
	}
	a.host = h
	if renewals != nil {
		renewals.Follow()
	}

	a.downloads = downloads.New(downloads.Options{Link: h.DownloadLink, PlainHTTP: h.PlainHTTPFile, Emit: a.emit, Announce: a.announce,
		Transport: &http.Transport{Proxy: http.ProxyFromEnvironment, TLSClientConfig: netx.TLSConfig(), TLSHandshakeTimeout: 10 * time.Second,
			ResponseHeaderTimeout: 30 * time.Second, IdleConnTimeout: 30 * time.Second, ForceAttemptHTTP2: true}})
	a.bridgeFort.app = a
	a.bridgeFort.load()
	bridge := devicebridge.Options{Nexus: &a.bridgeFort, Ready: a.nexus, ConfigDir: a.at.config, Emit: a.emit, ShellsOnly: !hasDeviceBridge,
		Shells:          newShells(a.at.config, a.at.data, a.lessee),
		Fort:            func() (string, string) { f := a.bridgeFort.get(); return f, h.Label(a.ctx, f) },
		FortID:          func() string { return a.fortID(a.bridgeFort.get()) },
		RefreshServices: func(context.Context) { h.RefreshServices() }, OnStatus: func(devicebridge.Status) { a.desk.Refresh() }}
	if hasDeviceBridge {
		a.browsers = newBrowsers(a.ctx, a.at.data, browserbridge.Launcher{}, func(localID string) string { return a.lessee(localID) })
		a.browsers.onChange(func() { a.request.refresh(); a.fileShare.refresh() })
		a.browsers.tabs.chooseFiles = a.fileShare.open
		a.browsers.tabs.editAccess = func(id string) { go a.desk.EditAccess(devicebridge.BrowserLocalID(id)) }
		a.browsers.tabs.adding = a.shareTab
		bridge.Serial, bridge.Browsers = newSerialPorts(serialbridge.NewSystem()), a.browsers
	}
	a.bridge = devicebridge.New(bridge)
	if hasDeviceBridge {
		a.printers.init()
	}
	if err := a.startLocal(paths); err != nil {
		h.Close()
		return err
	}
	a.cycle = clock.HourCycle()
	a.ready.Store(true)
	return nil
}

func (a *app) startLocal(paths stack.LocalPaths) error {
	const name = "Local WorkFort"
	bearer := func(ctx context.Context) (string, error) { return a.host.Bearer(ctx, stack.LocalFortID, name) }
	client := &http.Client{Timeout: 30 * time.Second}
	var err error
	a.local, err = local.New(local.Options{Paths: paths, Emit: a.emit,
		SaveSignIn: func(ctx context.Context, f stack.LocalFortEntry) error {
			return a.host.SaveSignIn(ctx, stack.LocalFortID, f.Pylon, f.IssuerURL, f.ClientID, f.RedirectURI)
		},
		ClearSession: func(ctx context.Context) {
			if err := a.host.ForgetSignIn(ctx, stack.LocalFortID); err != nil {
				slog.Warn("Local WorkFort's sign-in not cleared", "error", err)
			}
		},
		Bearer:     func(ctx context.Context, fort string) (string, error) { return a.host.Bearer(ctx, fort, name) },
		ForgetApps: apps.ForgetAll,
		ReadTools: func(ctx context.Context, engine stack.Engine, m *stack.Manifest) (tools []local.Tool, ok bool, err error) {
			s, err := apps.ReadToolsStatus(ctx, engine, m)
			if err != nil || s.Last == nil {
				return nil, true, err
			}
			for _, t := range s.Last.Tools {
				tools = append(tools, local.Tool{Name: t.Name, Version: t.Version, OK: t.OK})
			}
			return tools, s.Last.OK, nil
		},
		DownloadTools: func(ctx context.Context, engine stack.Engine, m *stack.Manifest, tools []string, net stack.NetworkRuntime) (int64, bool, error) {
			run, err := apps.DownloadTools(ctx, engine, m, tools, net)
			if err != nil {
				return 0, false, err
			}
			return run.ExitCode, run.Outcome != nil && run.Outcome.OK, nil
		},
		RestartAgent: func(ctx context.Context, agent string) (asleep bool, warning string) {
			flow, err := a.local.ServiceURL("flow")
			if err != nil {
				return false, err.Error()
			}
			hive, err := a.local.ServiceURL("hive")
			if err != nil {
				return false, err.Error()
			}
			r := apps.RestartAgent(ctx, &apps.AgentServices{HTTP: client, FlowURL: flow, HiveURL: hive, Bearer: bearer}, agent)
			return r.Asleep, r.Warning
		},
	})
	if err != nil {
		return err
	}
	a.apps = apps.New(apps.Options{Paths: paths, Manifest: a.local.Manifest, Lock: a.local.Lock, NetworkRuntime: a.local.NetworkRuntime,
		Bearer: bearer, GamesSupported: local.GamesSupported, OpenURL: webview.Browse,
		Engine: a.local.Engine})
	return nil
}

// open shows the window and starts what needs one. On the main thread.
func (a *app) open() error {
	if err := a.desk.StartTray(); err != nil {
		slog.Warn("no tray icon; closing the window quits", "error", err)
	}
	o := webview.Options{Title: a.title(), Page: a.host.Bootstrap(), HourCycle: a.cycle, Camera: true, Hidden: a.desk.StartHidden(),
		MinWidth: desktop.MinWidth, MinHeight: desktop.MinHeight, Width: desktop.DefaultWidth, Height: desktop.DefaultHeight,
		CloseRequested: func() bool { a.savePlace(); return a.desk.OnCloseRequested() },
		Focused:        a.updates.CheckBinary, Moved: a.moved, Closed: a.quit}
	last := desktop.LoadWindowState(a.at.config, nil)
	a.place = webview.Geometry{Width: last.Width, Height: last.Height, Maximized: last.Maximized}
	if last.X != nil && last.Y != nil {
		a.place.X, a.place.Y = *last.X, *last.Y
		place := a.place
		o.Place = &place
	} else {
		o.Width, o.Height = last.Width, last.Height
	}
	w, err := webview.Open(o)
	if err != nil {
		return err
	}
	a.window.Store(w)

	a.work.Go(func() { a.desk.Run(a.ctx) })
	a.work.Go(func() { a.updates.Run(a.ctx) })
	a.work.Go(func() { a.presence.Run(a.ctx) })
	a.work.Go(func() { a.bridge.Run(a.ctx) })
	if hasDeviceBridge {
		a.work.Go(func() { a.printers.bridge.Run(a.ctx) })
	}
	if a.browsers != nil && a.instance != nil {
		if l, err := a.instance.Listen(browserChannel); err != nil {
			slog.Warn("no tabs can be shared from Chrome", "error", err)
		} else {
			a.work.Go(func() { a.browsers.serve(a.ctx, l) })
		}
	}
	a.work.Go(a.watchClock)
	a.work.Go(func() {
		desktop.Heartbeat(a.ctx, "main thread", func(sent, answered func()) { sent(); webview.Do(func() { answered() }) }, a.log.Trace)
	})
	a.work.Go(func() { desktop.Heartbeat(a.ctx, "page", w.Ping, a.log.Trace) })
	a.startSudo()
	return nil
}

// quit ends the main loop, after which run calls stop. From any goroutine.
func (a *app) quit() {
	a.ending.Begin()
	webview.Quit()
}

// giveUp ends the process when its own end hangs, or at once for a second SIGTERM.
func (a *app) giveUp(forced bool) {
	if !forced && a.updates.Restarting() {
		closed := make(chan struct{})
		go func() { a.instance.Close(); close(closed) }()
		select {
		case <-closed:
		case <-time.After(time.Second):
		}
		if err := a.updates.Relaunch(); err != nil { // on Linux it returns only then
			slog.Error("WorkFort can't restart", "error", err)
			os.Exit(1)
		}
	}
	// The user wanted this end: a failure would have systemd start WorkFort again.
	os.Exit(0)
}

// trace writes down where the end of WorkFort hangs.
func (a *app) trace(why string) {
	a.log.Trace(why)
	if err := desktop.TraceCrash(a.at.logs, why); err != nil {
		slog.Warn("no trace in the log of crashes", "error", err)
	}
}

// client is this program, as the user's forts hear of it.
func (a *app) client(context.Context) (domain.Client, error) {
	c := domain.Client{Platform: update.Platform(), Version: version, OSVersion: desktop.OSVersion(), Channel: channel}
	c.Currency, c.CheckedAt = a.updates.Currency()
	return c, nil
}

// moved keeps the size to go back to while the window is maximized.
func (a *app) moved(g webview.Geometry) {
	if g.Maximized {
		a.place.Maximized = true
		return
	}
	a.place = g
}

func (a *app) savePlace() {
	p := a.place
	if err := desktop.SaveWindowState(a.at.config, desktop.WindowState{Width: p.Width, Height: p.Height, X: &p.X, Y: &p.Y, Maximized: p.Maximized}); err != nil {
		slog.Warn("the window's place was not saved", "error", err)
	}
}

// stop ends every part, on the main thread after its loop. Streams of phones are cut
// and unfinished downloads removed before it returns.
func (a *app) stop() {
	phase := a.ending.Phase
	if a.window.Load() != nil {
		phase("window place", a.savePlace)
	}
	a.window.Store(nil)
	a.cancel()
	phase("sudo approvals", func() {
		a.following.Lock() // after a change of forts that is going on
		defer a.following.Unlock()
		a.sudo.Load().Close()
	})
	phase("downloads", a.downloads.Close)
	phase("notifications", a.toasts.Close)
	phase("background work", a.work.Wait)
	if a.browsers != nil {
		phase("browsers", a.browsers.close)
	}
	phase("tray icon", a.desk.StopTray)
	if !a.updates.Restarting() { // else WorkFort is back in a moment
		a.ending.LongPhase("Local WorkFort", local.QuitTimeout+2*time.Second, a.local.OnExit)
	}
	phase("windows", func() {
		a.review.end()
		a.newBrowser.end()
		a.printers.end()
		a.shells.end()
		a.request.end()
		a.fileShare.end()
	})
	phase("host", func() {
		if err := a.host.Close(); err != nil {
			slog.Warn("closing", "error", err)
		}
	})
}

func (a *app) watchClock() {
	tick := time.NewTicker(clockCheck)
	defer tick.Stop()
	for last := a.cycle; ; {
		select {
		case <-a.ctx.Done():
			return
		case <-tick.C:
		}
		if now := clock.HourCycle(); now != "" && now != last {
			last = now
			a.emit("workfort:hour-cycle", map[string]any{"hourCycle": now, "is24Hour": now == "h23"})
		}
	}
}

var flowItem = regexp.MustCompile(`\bwi_[0-9a-f]{4,64}\b`)

// notify shows the page's notifications, but not Flow's own about a sudo request that
// is shown here already.
func (a *app) notify(ctx context.Context, command string, args json.RawMessage) (any, error) {
	if command == "show_desktop_notification" {
		var n struct{ Route string }
		json.Unmarshal(args, &n) // Invoke reports it
		if item := flowItem.FindString(n.Route); item != "" && a.sudo.Load().Shows(ctx, item) {
			return nil, nil
		}
	}
	return a.toasts.Invoke(ctx, command, args)
}

// announce shows a notification of the app itself.
func (a *app) announce(title, body string) {
	args, _ := json.Marshal(map[string]string{"title": title, "body": body})
	if _, err := a.toasts.Invoke(a.ctx, "show_desktop_notification", args); err != nil {
		slog.Warn("notification not shown", "error", err)
	}
}

// nexus says whether there is something for the phones to connect to.
func (a *app) nexus(ctx context.Context) devicebridge.ConnectionState {
	switch {
	case len(a.host.SignedInForts(ctx, a.bridgeFort.get())) == 0:
		return devicebridge.NoSession
	case !a.host.HasService(ctx, a.bridgeFort.get(), "nexus"):
		return devicebridge.NoNexus
	}
	return devicebridge.Connecting
}

// pickFolder is local_pick_directory: the user chooses in the system's own dialog.
func pickFolder(ctx context.Context, _ string, args json.RawMessage) (any, error) {
	var in struct{ Title string }
	if len(args) > 0 && json.Unmarshal(args, &in) != nil {
		return nil, errors.New("invalid arguments")
	}
	if strings.TrimSpace(in.Title) == "" {
		in.Title = "Choose a folder"
	}
	path, err := picked(ctx, in.Title, webview.PickFolder)
	if err != nil {
		return nil, fmt.Errorf("folder picker: %w", err)
	}
	if path == "" {
		return nil, nil
	}
	return path, nil
}

// picked waits for the user's choice in a dialog of the system: empty is none.
func picked[T any](ctx context.Context, title string, dialog func(title string, done func(T, error))) (T, error) {
	type choice struct {
		chosen T
		err    error
	}
	c := make(chan choice, 1)
	dialog(title, func(chosen T, err error) { c <- choice{chosen, err} })
	select {
	case got := <-c:
		return got.chosen, got.err
	case <-ctx.Done():
		var none T
		return none, ctx.Err()
	}
}

// mainWindow is the main window for the parts. Not for the main thread.
type mainWindow struct{ a *app }

func (m mainWindow) status() webview.Status {
	if w := m.a.window.Load(); w != nil {
		return w.Status()
	}
	return webview.Status{}
}
func (m mainWindow) Visible() bool   { return m.status().Visible }
func (m mainWindow) Minimized() bool { return m.status().Minimized }
func (m mainWindow) Focused() bool   { return m.status().Focused }
func (m mainWindow) Show() {
	if w := m.a.window.Load(); w != nil {
		w.Show()
	}
}
func (m mainWindow) Hide() {
	if w := m.a.window.Load(); w != nil {
		w.Hide()
	}
}
func (m mainWindow) Reload() error {
	w := m.a.window.Load()
	if w == nil {
		return errors.New("no window")
	}
	w.Reload()
	return nil
}

// lessee is who has a device of the bridge, or "".
func (a *app) lessee(localID string) string {
	for _, d := range a.bridge.Status().Devices {
		if d.LocalID == localID && d.Lease != nil {
			return d.Lease.Lessee
		}
	}
	return ""
}

// phones are the device bridge as the tray's menu needs it.
type phones struct{ a *app }

func (p phones) TrayStatus() desktop.BridgeStatus {
	s := p.a.bridge.Status()
	out := desktop.BridgeStatus{Enabled: s.Enabled}
	for _, d := range s.Devices {
		off := false
		switch d.Kind {
		case devicebridge.SerialKind:
			off = !s.SerialEnabled
		case devicebridge.ShellKind:
			off = d.DeviceID == nil // one that isn't shared says nothing here
		case devicebridge.BrowserKind:
		default:
			off = !s.PhonesEnabled
		}
		if off {
			continue
		}
		x := desktop.Phone{LocalID: d.LocalID, Name: d.Label, Label: devicebridge.TrayPhoneLabel(d), Shared: d.DeviceID != nil,
			InUse: d.Lease != nil}
		if d.LastError != nil {
			x.Note = *d.LastError
		}
		out.Phones = append(out.Phones, x)
	}
	return out
}

func (p phones) SetEnabled(on bool) error {
	if on {
		if err := p.a.shareWithShown(); err != nil {
			return err
		}
	}
	_, err := p.a.bridge.SetEnabled(on)
	return err
}

func (p phones) device(localID string) (devicebridge.DeviceStatus, error) {
	for _, d := range p.a.bridge.Status().Devices {
		if d.LocalID == localID && (d.DeviceID != nil || d.Lease != nil) {
			return d, nil
		}
	}
	return devicebridge.DeviceStatus{}, errors.New("the phone isn't shared any more")
}

func (p phones) Disconnect(ctx context.Context, localID string) error {
	d, err := p.device(localID)
	if err != nil {
		return err
	}
	if d.Lease != nil && d.Lease.Local {
		p.a.bridge.TakeBackLocally(localID)
		return nil
	}
	return p.a.bridge.TakeBack(ctx, *d.DeviceID)
}
