// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"path/filepath"
	"slices"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
	"github.com/Work-Fort/Scope/go/scope/internal/printerbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/webview"
)

// The window for a 3D printer: to add one, or to let the fort move it.
const (
	printerTitle                      = "3D Printers - WorkFort"
	printerPage                       = "printer.html"
	printerWidth, printerHeight       = 480, 600
	printerMinWidth, printerMinHeight = 360, 360
)

// printerCommands are the main page's. It runs the interfaces of the fort's services, so
// it gets no address, serial number or access code, and can only take control away: to
// give it, as to add a printer, it can show the window.
var printerCommands = []string{"printers_status", "printers_add", "printers_share", "printers_control", "printers_remove"}

// printerWindowCommands are for the window only.
var printerWindowCommands = []string{"printer_window_state", "printer_window_find", "printer_window_add", "printer_window_allow", "printer_window_close"}

// printers are the 3D printers on the user's network. As with newBrowser, the window has a
// server of its own; its fields are the main thread's.
type printers struct {
	app    *app
	bridge *printerbridge.Bridge // nil without hasDeviceBridge
	window *webview.Window
	server *loopback.Server
}

func (p *printers) init() {
	a := p.app
	path := func(ctx context.Context, fort string) string {
		return a.host.WSPath(ctx, fort, printerbridge.Service, printerbridge.SocketSuffix)
	}
	p.bridge = printerbridge.New(printerbridge.Options{
		Dir: a.at.config, Secrets: stack.OSSecrets(filepath.Join(a.at.config, "printer-secrets")), Emit: a.emit,
		SignedIn:   func(ctx context.Context, fort string) bool { return len(a.host.SignedInForts(ctx, fort)) > 0 },
		HasService: func(ctx context.Context, fort string) bool { return path(ctx, fort) != "" },
		FortName:   func(fort string) string { return a.host.Label(a.ctx, fort) },
		Dial: func(ctx context.Context, fort string) (*websocket.Conn, error) {
			c, err := a.host.Port(fort).Dial(ctx, printerbridge.Service, path(ctx, fort))
			if err != nil {
				a.host.RefreshServices() // it may have moved
			}
			return c, err
		},
	})
}

// unshareRemoved: no later fort of the same name gets the printers of one that was removed.
func (p *printers) unshareRemoved() {
	gone := map[string]bool{}
	for _, s := range p.bridge.Status().Printers {
		if s.Shared && !p.app.host.Has(p.app.ctx, s.Fort) {
			gone[s.Fort] = true
		}
	}
	if len(gone) > 0 {
		// It waits for connections, which may ask the host something.
		go p.bridge.UnshareWhere(func(fort string) bool { return gone[fort] })
	}
}

// invokeMain answers the main page.
func (p *printers) invokeMain(_ context.Context, command string, args json.RawMessage) (any, error) {
	var in struct {
		ID      string `json:"id"`
		Enabled *bool  `json:"enabled"`
	}
	if len(args) > 0 && json.Unmarshal(args, &in) != nil {
		return nil, fmt.Errorf("invalid arguments for %s", command)
	}
	if in.Enabled == nil && (command == "printers_share" || command == "printers_control") {
		return nil, fmt.Errorf("%s needs %q", command, "enabled")
	}
	var err error
	switch command {
	case "printers_status":
	case "printers_add":
		p.open(nil)
	case "printers_share":
		if *in.Enabled {
			err = p.bridge.Share(in.ID, p.app.host.Main())
		} else {
			err = p.bridge.Unshare(in.ID)
		}
	case "printers_control":
		if *in.Enabled {
			var ask printerbridge.Asked
			if ask, err = p.bridge.Ask(in.ID); err == nil {
				p.open(&ask)
			}
		} else {
			err = p.bridge.DenyControl(in.ID)
		}
	case "printers_remove":
		err = p.bridge.Remove(in.ID)
	default:
		err = errors.New("unknown command")
	}
	if err != nil {
		return nil, err
	}
	return p.bridge.Status(), nil
}

// open shows the window to add a printer, or to answer ask. One that is open already
// stays as it is.
func (p *printers) open(ask *printerbridge.Asked) {
	webview.Do(func() {
		if p.window != nil {
			p.window.Show()
			return
		}
		if err := p.create(ask); err != nil {
			slog.Error("3D printers: can't open the window", "error", err)
			p.end()
		}
	})
}

func (p *printers) create(ask *printerbridge.Asked) (err error) {
	if p.server, err = p.serve(ask); err != nil {
		return err
	}
	p.window, err = webview.Open(webview.Options{Title: printerTitle, Page: p.server.Bootstrap(), HourCycle: p.app.cycle,
		Width: printerWidth, Height: printerHeight, MinWidth: printerMinWidth, MinHeight: printerMinHeight, Closed: p.end})
	return err
}

// serve starts the server of one window.
func (p *printers) serve(ask *printerbridge.Asked) (*loopback.Server, error) {
	w := &printerWindow{bridge: p.bridge, ask: ask, theme: p.app.host.Theme, close: p.close}
	return loopback.StartApproval(loopback.ApprovalPage(p.app.web, printerPage), w.invoke, printerWindowCommands...)
}

func (p *printers) end() {
	if p.server != nil {
		p.server.Close()
	}
	p.server, p.window = nil, nil
}

func (p *printers) close() {
	webview.Do(func() {
		if p.window != nil {
			p.window.Close()
		}
	})
}

// printerWindow answers one window.
type printerWindow struct {
	bridge *printerbridge.Bridge
	ask    *printerbridge.Asked // nil: to add a printer
	theme  func(context.Context) string
	close  func()
}

type printerWindowState struct {
	Theme string `json:"theme"`
	// Control is nil in the window to add a printer.
	Control *printerControl `json:"control"`
}

type printerControl struct {
	Name     string   `json:"name"`
	FortName string   `json:"fort_name"`
	Storage  []string `json:"storage"`
}

// printerProblem is which of the user's entries is wrong, or "" if it is done.
type printerProblem struct {
	Problem string `json:"problem"`
}

func (w *printerWindow) invoke(ctx context.Context, command string, args json.RawMessage) (any, error) {
	read := func(into any) error {
		d := json.NewDecoder(bytes.NewReader(args))
		d.DisallowUnknownFields()
		if d.Decode(into) != nil {
			return errors.New("the command has missing or unreadable arguments")
		}
		return nil
	}
	var err error
	switch {
	case !slices.Contains(printerWindowCommands, command):
		return nil, errors.New("unknown command")
	case command == "printer_window_state":
		s := printerWindowState{Theme: w.theme(ctx)}
		if w.ask != nil {
			s.Control = &printerControl{Name: w.ask.Name, FortName: w.ask.FortName, Storage: append([]string{}, w.ask.Storage...)}
		}
		return s, nil
	case command == "printer_window_find" && w.ask == nil:
		return w.bridge.Find(ctx)
	case command == "printer_window_add" && w.ask == nil:
		var in struct {
			Host       string `json:"host"`
			Name       string `json:"name"`
			AccessCode string `json:"access_code"`
		}
		if err := read(&in); err != nil {
			return nil, err
		}
		err = w.bridge.Add(ctx, in.Host, in.Name, in.AccessCode)
	case command == "printer_window_allow" && w.ask != nil:
		var in struct {
			Storage []string `json:"storage"`
		}
		if err := read(&in); err != nil {
			return nil, err
		}
		// For the fort that the window names, whatever the main page did meanwhile.
		err = w.bridge.AllowControl(w.ask.ID, w.ask.Fort, in.Storage)
	case command == "printer_window_close":
	default:
		return nil, errors.New("this window is for something else")
	}
	for target, problem := range map[error]string{printerbridge.ErrName: "name", printerbridge.ErrAccessCode: "access_code",
		printerbridge.ErrStorage: "storage", printerbridge.ErrNotFound: "host"} {
		if errors.Is(err, target) {
			return printerProblem{problem}, nil
		}
	}
	if err != nil {
		slog.Warn("3D printers: not saved", "command", command, "error", err)
		return nil, err
	}
	w.close()
	return printerProblem{}, nil
}
