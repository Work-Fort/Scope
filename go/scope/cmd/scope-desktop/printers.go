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

// The window for a 3D printer: to add one, to choose what the fort can do with it, or for
// its access code.
const (
	printerTitle                      = "3D Printers - WorkFort"
	printerPage                       = "printer.html"
	printerWidth                      = 480
	printerMinWidth, printerMinHeight = 360, 320
)

// printerCommands are the main page's. It runs the interfaces of the fort's services, so
// it gets no address, serial number or access code, and can't let the fort move a printer
// or trust another one: for these, as to add a printer, it can show the window.
var printerCommands = []string{"printers_status", "printers_add", "printers_share", "printers_edit", "printers_code", "printers_credentials", "printers_reconnect", "printers_remove"}

// printerWindowCommands are for the window only.
var printerWindowCommands = []string{"printer_window_state", "printer_window_find", "printer_window_add", "printer_window_edit", "printer_window_code", "printer_window_save_code", "printer_window_reconnect", "printer_window_close"}

// printers are the 3D printers on the user's network. As with newBrowser, the window has a
// server of its own; its fields are the main thread's.
type printers struct {
	app    *app
	bridge *printerbridge.Bridge // nil without hasDeviceBridge
	window *webview.Window
	server *loopback.Server
	cancel context.CancelFunc // ends what the window asked for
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
func (p *printers) invokeMain(ctx context.Context, command string, args json.RawMessage) (any, error) {
	var in struct {
		ID      string `json:"id"`
		Enabled *bool  `json:"enabled"`
	}
	if len(args) > 0 && json.Unmarshal(args, &in) != nil {
		return nil, fmt.Errorf("invalid arguments for %s", command)
	}
	if in.Enabled == nil && command == "printers_share" {
		return nil, fmt.Errorf("%s needs %q", command, "enabled")
	}
	var err error
	switch command {
	case "printers_status":
	case "printers_add":
		p.open(taskAdd, printerbridge.Asked{})
	case "printers_share":
		if *in.Enabled {
			err = p.bridge.Share(in.ID, p.app.host.Main())
		} else {
			err = p.bridge.Unshare(in.ID)
		}
	case "printers_edit", "printers_code", "printers_reconnect":
		var ask printerbridge.Asked
		if ask, err = p.bridge.Ask(in.ID); err != nil {
			break
		}
		task := map[string]printerTask{"printers_edit": taskEdit, "printers_code": taskCode, "printers_reconnect": taskReconnect}[command]
		if err = task.fits(ask); err == nil {
			p.open(task, ask)
		}
	case "printers_credentials": // from the fort's own interface, not from Settings
		var ask printerbridge.Asked
		if ask, err = p.bridge.AskFor(ctx, in.ID, p.app.host.Main()); err == nil {
			p.open(taskCode, ask)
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

// open shows the window for a task, about the printer in ask. One that is open already
// stays as it is.
func (p *printers) open(task printerTask, ask printerbridge.Asked) {
	webview.Do(func() {
		if p.window != nil {
			p.window.Show()
			return
		}
		if err := p.create(task, ask); err != nil {
			slog.Error("3D printers: can't open the window", "error", err)
			p.end()
		}
	})
}

func (p *printers) create(task printerTask, ask printerbridge.Asked) (err error) {
	if p.server, err = p.serve(task, ask); err != nil {
		return err
	}
	p.window, err = webview.Open(webview.Options{Title: printerTitle, Page: p.server.Bootstrap(), HourCycle: p.app.cycle,
		Width: printerWidth, Height: printerHeights[task], MinWidth: printerMinWidth, MinHeight: printerMinHeight, Closed: p.end})
	return err
}

// serve starts the server of one window.
func (p *printers) serve(task printerTask, ask printerbridge.Asked) (*loopback.Server, error) {
	open, cancel := context.WithCancel(p.app.ctx)
	w := &printerWindow{bridge: p.bridge, task: task, ask: ask, open: open, theme: p.app.host.Theme, close: p.close}
	s, err := loopback.StartApproval(loopback.ApprovalPage(p.app.web, printerPage), w.invoke, printerWindowCommands...)
	if err != nil {
		cancel()
		return nil, err
	}
	p.cancel = cancel
	return s, nil
}

func (p *printers) end() {
	if p.cancel != nil {
		p.cancel()
		p.cancel = nil
	}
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

// printerTask is what a window is for. It answers the commands of its task only.
type printerTask string

const (
	taskAdd       printerTask = "add"
	taskEdit      printerTask = "edit"      // what the fort can do
	taskCode      printerTask = "code"      // a new access code
	taskReconnect printerTask = "reconnect" // trust the device that answers now
)

// printerHeights are for what each window shows.
var printerHeights = map[printerTask]int{taskAdd: 640, taskEdit: 520, taskCode: 340, taskReconnect: 400}

// fits fails when there is nothing to ask about the printer.
func (t printerTask) fits(ask printerbridge.Asked) error {
	switch {
	case t == taskEdit && !ask.Shared:
		return printerbridge.ErrNotShared
	case t == taskReconnect && ask.State != printerbridge.PrinterChanged:
		return errors.New("no other printer answered")
	}
	return nil
}

// printerWindow answers one window.
type printerWindow struct {
	bridge *printerbridge.Bridge
	task   printerTask
	ask    printerbridge.Asked // empty to add a printer
	open   context.Context     // ends with the window
	theme  func(context.Context) string
	close  func()
}

type printerWindowState struct {
	Theme string      `json:"theme"`
	Task  printerTask `json:"task"`
	// Printer is nil in the window to add one.
	Printer *printerInWindow `json:"printer"`
}

type printerInWindow struct {
	Name     string   `json:"name"`
	Driver   string   `json:"driver"`
	Model    string   `json:"model"`
	FortName string   `json:"fort_name"`
	Control  bool     `json:"allow_control"`
	Storage  []string `json:"storage"`
}

// printerProblem is which of the user's entries is wrong, or what the printer said, or ""
// if it is done.
type printerProblem struct {
	Problem string `json:"problem"`
}

var printerProblems = map[error]string{
	printerbridge.ErrName: "name", printerbridge.ErrAccessCode: "access_code", printerbridge.ErrStorage: "storage", printerbridge.ErrNotFound: "host",
	printerbridge.ErrCodeRefused: "refused", printerbridge.ErrUnreachable: "unreachable", printerbridge.ErrOther: "other", printerbridge.ErrBusy: "busy",
}

func (w *printerWindow) invoke(ctx context.Context, command string, args json.RawMessage) (any, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer context.AfterFunc(w.open, cancel)()
	read := func(into any) error {
		d := json.NewDecoder(bytes.NewReader(args))
		d.DisallowUnknownFields()
		if d.Decode(into) != nil {
			return errors.New("the command has missing or unreadable arguments")
		}
		return nil
	}
	var code struct {
		AccessCode string `json:"access_code"`
	}
	var err error
	switch {
	case !slices.Contains(printerWindowCommands, command):
		return nil, errors.New("unknown command")
	case command == "printer_window_state":
		s := printerWindowState{Theme: w.theme(ctx), Task: w.task}
		if w.task != taskAdd {
			s.Printer = &printerInWindow{Name: w.ask.Name, Driver: w.ask.Driver, Model: w.ask.Model, FortName: w.ask.FortName, Control: w.ask.Control, Storage: append([]string{}, w.ask.Storage...)}
		}
		return s, nil
	case command == "printer_window_find" && w.task == taskAdd:
		return w.bridge.Find(ctx)
	case command == "printer_window_add" && w.task == taskAdd:
		var in struct {
			Host       string `json:"host"`
			Name       string `json:"name"`
			AccessCode string `json:"access_code"`
		}
		if err := read(&in); err != nil {
			return nil, err
		}
		err = w.bridge.Add(ctx, in.Host, in.Name, in.AccessCode)
	case command == "printer_window_edit" && w.task == taskEdit:
		var in struct {
			Control *bool    `json:"allow_control"`
			Storage []string `json:"storage"`
		}
		if err := read(&in); err != nil {
			return nil, err
		}
		switch {
		case in.Control == nil:
			return nil, errors.New("the command needs \"allow_control\"")
		case *in.Control:
			// For the fort that the window names, whatever the main page did meanwhile.
			err = w.bridge.AllowControl(w.ask.ID, w.ask.Fort, in.Storage)
		default:
			err = w.bridge.DenyControl(w.ask.ID)
		}
	case command == "printer_window_code" && w.task == taskCode:
		if err := read(&code); err != nil {
			return nil, err
		}
		err = w.bridge.UpdateCode(ctx, w.ask.ID, code.AccessCode)
	case command == "printer_window_save_code" && w.task == taskCode:
		if err := read(&code); err != nil {
			return nil, err
		}
		err = w.bridge.SaveCode(w.ask.ID, code.AccessCode)
	case command == "printer_window_reconnect" && w.task == taskReconnect:
		if err := read(&code); err != nil {
			return nil, err
		}
		err = w.bridge.ConnectAgain(ctx, w.ask.ID, code.AccessCode)
	case command == "printer_window_close":
	default:
		return nil, errors.New("this window is for something else")
	}
	for target, problem := range printerProblems {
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
