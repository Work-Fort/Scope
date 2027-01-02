// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/devicebridge"
	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
	"github.com/Work-Fort/Scope/go/scope/internal/sudoapproval"
)

// What the parts have to do with the user's forts. The main window shows one of them;
// sudo requests and lent phones stay with the fort that they belong to.

// follow is the sudo service of the fort that the app shows. Each fort gets one of its
// own, bound to that fort, so an answer can't reach another one.
type follow struct {
	sync.Mutex
	fort string
}

// startSudo starts the service for the fort shown now, and ends the one of an earlier
// fort: its requests go on waiting there. Not on the main thread, except at the start.
func (a *app) startSudo() {
	a.following.Lock()
	defer a.following.Unlock()
	fort := a.host.Main()
	old := a.sudo.Load()
	if a.ctx.Err() != nil || old != nil && fort == a.following.fort {
		return
	}
	if old != nil {
		a.review.close() // it shows a request of the earlier fort
		old.Close()
		slog.Info("WorkFort shows another fort", "fort", fort)
	}
	a.following.fort = fort
	a.sudo.Store(sudoapproval.Start(a.ctx, sudoapproval.Options{Flow: a.host.Port(fort), FortName: func() string { return a.host.Label(a.ctx, fort) },
		OpenWindow: a.review.open, CloseWindow: a.review.close,
		EmitMain: a.emit, EmitReview: a.review.emit, MainOpen: func() bool { return a.window.Load() != nil },
		SetTray: func(s sudoapproval.Summary) { a.desk.SetSudo(int(s.Open), int(s.Notices)) }}))
}

// fortsChanged: the app shows another fort, one was removed, or has another name. It
// waits for no window.
func (a *app) fortsChanged() {
	a.presence.Wake()
	if a.ready.Load() {
		a.unshareRemoved()
		a.bridge.CheckShellFort()
		if hasDeviceBridge {
			a.printers.unshareRemoved()
		}
	}
	go func() {
		if !a.ready.Load() || a.ctx.Err() != nil {
			return
		}
		if w := a.window.Load(); w != nil {
			w.SetTitle(a.title())
			a.startSudo()
		}
		a.desk.Refresh()
	}()
}

// title names the fort, as an action in the wrong one can do harm.
func (a *app) title() string {
	if _, forts := a.host.Labels(a.ctx); forts == 0 {
		return "WorkFort"
	}
	return a.host.Label(a.ctx, a.host.Main()) + " - WorkFort"
}

// bridgeFort is the fort that all devices are shared with: the one that was shown when the
// user last turned on phones, serial ports or shells, or turned on or added a browser while nothing
// else was shared.
// Looking at another fort shares nothing with it. Shells go off when it changes.
type bridgeFort struct {
	app *app

	mu   sync.Mutex
	name string
}

const (
	bridgeFortFile = "device-bridge-fort"
	// bridgeFortBefore was the only one that phones could be shared with.
	bridgeFortBefore = "default"
)

func (b *bridgeFort) load() {
	b.name = bridgeFortBefore
	if text, err := os.ReadFile(filepath.Join(b.app.at.config, bridgeFortFile)); err == nil && strings.TrimSpace(string(text)) != "" {
		b.name = strings.TrimSpace(string(text))
	}
}

// unshareRemoved turns off all devices when their fort was removed: neither another fort of
// that name nor the default one gets them.
func (a *app) unshareRemoved() {
	if fort := a.bridgeFort.get(); fort == bridgeFortBefore || a.host.Has(a.ctx, fort) {
		return
	}
	err := a.bridge.Move(func() error {
		if err := a.bridge.StopSharing(); err != nil {
			return err // it goes on being for the name that is gone
		}
		return a.bridgeFort.set(bridgeFortBefore)
	})
	if err != nil {
		slog.Warn("device bridge: still for the fort that was removed", "error", err)
	}
}

// fortID tells a fort from a later one of the same name, or from itself at another address. It is
// "" for one without an address. Local WorkFort may change its port, but not the computer.
func (a *app) fortID(fort string) string {
	address := a.host.Address(a.ctx, fort)
	u, err := url.Parse(address)
	if address == "" || err != nil {
		return ""
	}
	if ip := net.ParseIP(u.Hostname()); fort == stack.LocalFortID && (ip.IsLoopback() || u.Hostname() == "localhost") {
		return fort
	}
	return fort + " " + address
}

func (b *bridgeFort) get() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.name
}

func (b *bridgeFort) set(fort string) error {
	if err := os.MkdirAll(b.app.at.config, 0o700); err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(b.app.at.config, bridgeFortFile), []byte(fort+"\n"), 0o600); err != nil {
		return err
	}
	b.mu.Lock()
	b.name = fort
	b.mu.Unlock()
	return nil
}

func (b *bridgeFort) Call(ctx context.Context, service, method, path string, body []byte) (int, []byte, error) {
	return b.app.host.Port(b.get()).Call(ctx, service, method, path, body)
}

func (b *bridgeFort) Dial(ctx context.Context, service, path string) (*websocket.Conn, error) {
	return b.app.host.Port(b.get()).Dial(ctx, service, path)
}

// shareWithShown makes the fort that is shown the one that devices are shared with; the
// connection to an earlier one is cut first.
func (a *app) shareWithShown() error { return a.shareWith(a.host.Main()) }

func (a *app) shareWith(fort string) error {
	if fort == a.bridgeFort.get() {
		return nil
	}
	err := a.bridge.Move(func() error { return a.bridgeFort.set(fort) })
	if err != nil {
		slog.Warn("device bridge: the fort was not saved", "error", err)
	}
	return err
}

// beforeNewBrowser runs before there is a new browser or shared tab. When nothing else is
// shared, such as after the fort of the devices was removed, it is for the fort that is shown.
func (a *app) beforeNewBrowser() error {
	if a.bridge.Shares() {
		return nil
	}
	return a.shareWithShown()
}

// shareTab turns on a tab that the user just shared in their browser. After an error the tab
// is listed, but off.
func (a *app) shareTab(id string) {
	if a.beforeNewBrowser() == nil { // it logs its error
		a.shareNew(id, false)
	}
}

// shareIsolated turns on an isolated browser that the user just made, as shareTab does.
func (a *app) shareIsolated(id string) { a.shareNew(id, true) }

func (a *app) shareNew(id string, lasting bool) {
	if err := a.bridge.ShareBrowser(devicebridge.BrowserLocalID(id), lasting); err != nil {
		slog.Warn("device bridge: the new browser is not shared", "error", err)
	}
}

// invokeBridge answers the page's commands about devices. Turning on phones or serial ports
// shares with the fort that is shown, and so does a browser when nothing else is shared. Shells
// only go off here.
func (a *app) invokeBridge(ctx context.Context, command string, args json.RawMessage) (any, error) {
	var in struct {
		Enabled bool   `json:"enabled"`
		Kind    string `json:"kind"`
		LocalID string `json:"localId"`
	}
	on := json.Unmarshal(args, &in) == nil && in.Enabled
	browser := command == "set_device_sharing_enabled" && strings.HasPrefix(in.LocalID, devicebridge.BrowserLocalID("")) ||
		command == "set_device_kind_enabled" && in.Kind == devicebridge.BrowserKind
	others := command == "set_device_bridge_enabled" || command == "set_device_kind_enabled" && !browser
	if on && in.Kind == devicebridge.ShellKind {
		return nil, devicebridge.ErrOwnWindow // before the devices move
	}
	if on && (others || browser && !a.bridge.Shares()) {
		if err := a.shareWithShown(); err != nil {
			return nil, err
		}
	}
	return a.bridge.Invoke(ctx, command, args)
}
