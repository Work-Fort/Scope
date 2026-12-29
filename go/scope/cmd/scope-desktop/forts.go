// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/devicebridge"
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
	if a.ready.Load() && a.bridge != nil {
		a.unshareRemoved()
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

// bridgeFort is the fort that the phones are shared with: the one that was shown when the
// user turned sharing on. Looking at another fort shares nothing with it.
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

// unshareRemoved ends the sharing of phones with a fort that was removed, before another
// one can get its name.
func (a *app) unshareRemoved() {
	if fort := a.bridgeFort.get(); fort == bridgeFortBefore || a.host.Has(a.ctx, fort) {
		return
	}
	if _, err := a.bridge.SetEnabled(false); err != nil {
		slog.Warn("device bridge: not turned off", "error", err)
		return // it goes on being for the name that is gone
	}
	if err := a.bridgeFort.set(bridgeFortBefore); err != nil {
		slog.Warn("device bridge: the fort was not saved", "error", err)
	}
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

// shareWithShown turns the bridge on or off. On shares the phones with the fort that is
// shown; every connection to an earlier one is cut first.
func (a *app) shareWithShown(on bool) (devicebridge.Status, error) {
	if fort := a.host.Main(); on && fort != a.bridgeFort.get() {
		if s, err := a.bridge.SetEnabled(false); err != nil {
			return s, err
		}
		if err := a.bridgeFort.set(fort); err != nil {
			slog.Warn("device bridge: the fort was not saved", "error", err)
			return a.bridge.Status(), err
		}
	}
	return a.bridge.SetEnabled(on)
}

// invokeBridge answers the page's commands about phones.
func (a *app) invokeBridge(ctx context.Context, command string, args json.RawMessage) (any, error) {
	var in struct {
		Enabled bool `json:"enabled"`
	}
	if command == "set_device_bridge_enabled" && json.Unmarshal(args, &in) == nil && in.Enabled {
		return a.shareWithShown(true)
	}
	return a.bridge.Invoke(ctx, command, args)
}
