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
	"net/http"
	"net/url"
	"slices"

	"github.com/Work-Fort/Scope/go/scope/internal/devicebridge"
	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
	"github.com/Work-Fort/Scope/go/scope/internal/webview"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// The window for what gives agents a shell of this computer: whom their commands run as, and
// who may use a shell.
const (
	shellsTitle                     = "Shells - WorkFort"
	shellsPage                      = "shells.html"
	shellsMinWidth, shellsMinHeight = 360, 320

	openShellAccount = "open_shell_account"
	openShellAccess  = "open_shell_access"
)

// shellCommands are the main page's. It also runs the interfaces of the fort's services, so
// all that it can do is show the window. What takes a shell away is in devicebridge.Commands.
var shellCommands = []string{openShellAccount, openShellAccess}

// shellWindowCommands are for the window only.
var shellWindowCommands = []string{"shell_window_state", "shell_window_check", "shell_window_save", "shell_window_agents", "shell_window_teams",
	"shell_window_allowed", "shell_window_add", "shell_window_remove", "shell_window_close"}

// shellTask is what a window is for. It answers the commands of its task only.
type shellTask string

const (
	taskAccount shellTask = "account" // whom commands run as; "Save" also turns shells on
	taskAccess  shellTask = "access"  // who may use one shell; "Add" also turns it on
)

// shellSizes are those of the dialogs in the main window that these were.
var shellSizes = map[shellTask][2]int{taskAccount: {560, 720}, taskAccess: {640, 640}}

// shellWindow is the window, which has a server of its own, as with review. Its fields are
// the main thread's.
type shellWindow struct {
	app    *app
	window *webview.Window
	server *loopback.Server
	cancel context.CancelFunc // ends what the window asked for
	// openWindow is webview.Open.
	openWindow func(webview.Options) (*webview.Window, error)
}

// invokeMain answers the main page, which learns nothing but whether the window comes.
func (w *shellWindow) invokeMain(_ context.Context, command string, args json.RawMessage) (any, error) {
	var in struct {
		LocalID string `json:"localId"`
	}
	if len(args) > 0 && json.Unmarshal(args, &in) != nil {
		return nil, fmt.Errorf("invalid arguments for %s", command)
	}
	var ask shellAsk
	var err error
	switch command {
	case openShellAccount:
		ask, err = w.app.askAccount()
	case openShellAccess:
		ask, err = w.app.askAccess(in.LocalID)
	default:
		err = errors.New("unknown command")
	}
	if err != nil {
		return nil, err
	}
	w.open(ask)
	return nil, nil
}

// shellAsk is what a window is about. It is settled when the window opens, and nothing that the
// main page does later changes it.
type shellAsk struct {
	task shellTask
	// fort is its key, and fortID what it was then (app.fortID).
	fort, fortID, fortName string
	// turnOn: shells, or this one, are off.
	turnOn bool
	// shell is the one of taskAccess.
	shell devicebridge.LocalDevice
}

func (a *app) askAbout(task shellTask, fort string) (shellAsk, error) {
	id := a.fortID(fort)
	if id == "" {
		return shellAsk{}, errors.New("Sign in to a Fort to share shells.") //nolint:staticcheck // for the user
	}
	return shellAsk{task: task, fort: fort, fortID: id, fortName: a.host.Label(a.ctx, fort)}, nil
}

// askAccount is about the fort that is shown, unless shells are on already: then they stay with
// their fort.
func (a *app) askAccount() (shellAsk, error) {
	on, fort := a.bridge.Status().ShellsEnabled, a.host.Main()
	if on {
		fort = a.bridgeFort.get()
	}
	ask, err := a.askAbout(taskAccount, fort)
	ask.turnOn = !on
	return ask, err
}

func (a *app) askAccess(localID string) (shellAsk, error) {
	s := a.bridge.Status()
	i := slices.IndexFunc(s.Devices, func(d devicebridge.DeviceStatus) bool {
		return d.LocalID == localID && d.Kind == devicebridge.ShellKind
	})
	switch {
	case i < 0:
		return shellAsk{}, devicebridge.ErrNotAttached
	case !s.ShellsEnabled:
		return shellAsk{}, devicebridge.ErrShellFort
	}
	ask, err := a.askAbout(taskAccess, a.bridgeFort.get())
	ask.turnOn, ask.shell = !s.Devices[i].Enabled, s.Devices[i].LocalDevice
	return ask, err
}

// open shows the window. One that is open already stays as it is, so that nothing changes
// under the user's pointer.
func (w *shellWindow) open(ask shellAsk) {
	webview.Do(func() {
		if w.window != nil {
			w.window.Show()
			return
		}
		if err := w.create(ask); err != nil {
			slog.Error("shells: can't open the window", "error", err)
			w.end()
		}
	})
}

func (w *shellWindow) create(ask shellAsk) error {
	server, err := w.serve(ask)
	if err != nil {
		return err
	}
	w.server = server
	size := shellSizes[ask.task]
	window, err := w.openWindow(webview.Options{Title: shellsTitle, Page: w.server.Bootstrap(), HourCycle: w.app.cycle,
		Width: size[0], Height: size[1], MinWidth: shellsMinWidth, MinHeight: shellsMinHeight, Closed: w.end})
	if err == nil && w.server == nil { // gone already: nothing would ever close it again
		err = errors.New("the window closed while it opened")
	}
	if err == nil {
		w.window = window
	}
	return err
}

// serve starts the server of one window.
func (w *shellWindow) serve(ask shellAsk) (*loopback.Server, error) {
	open, cancel := context.WithCancel(w.app.ctx)
	s, err := loopback.StartApproval(loopback.ApprovalPage(w.app.web, shellsPage), w.answers(open, ask).invoke, shellWindowCommands...)
	if err != nil {
		cancel()
		return nil, err
	}
	w.cancel = cancel
	return s, nil
}

func (w *shellWindow) answers(open context.Context, ask shellAsk) *shellSetup {
	a := w.app
	return &shellSetup{ask: ask, open: open, bridge: a.bridge, theme: a.host.Theme, close: w.close, share: a.shareShells,
		hive: func(ctx context.Context, method, path string, body []byte) (int, []byte, error) {
			if a.fortID(ask.fort) != ask.fortID {
				return 0, nil, devicebridge.ErrShellFort
			}
			return a.host.CallFort(ctx, ask.fort, "hive", method, path, body)
		}}
}

func (w *shellWindow) end() {
	if w.cancel != nil {
		w.cancel()
		w.cancel = nil
	}
	if w.server != nil {
		w.server.Close()
	}
	w.server, w.window = nil, nil
}

func (w *shellWindow) close() {
	webview.Do(func() {
		if w.window != nil {
			w.window.Close()
		}
	})
}

// shareShells is "Save": for the fort that the window named, whatever is shown by now.
func (a *app) shareShells(ctx context.Context, ask shellAsk, account string) error {
	// Else the devices would move, and no shell be on.
	if err := a.bridge.AllowsShellAccount(ctx, account); err != nil {
		return err
	}
	if a.fortID(ask.fort) != ask.fortID {
		return devicebridge.ErrShellFort
	}
	if err := a.shareWith(ask.fort); err != nil {
		return err
	}
	_, err := a.bridge.ShareShells(ctx, ask.fortID, account)
	return err
}

// shellSetup answers one window.
type shellSetup struct {
	ask    shellAsk
	open   context.Context // ends with the window
	bridge *devicebridge.Bridge
	theme  func(context.Context) string
	close  func()
	share  func(ctx context.Context, ask shellAsk, account string) error
	// hive asks the Hive of the window's fort.
	hive func(ctx context.Context, method, path string, body []byte) (status int, answer []byte, err error)
}

type shellWindowState struct {
	Theme    string    `json:"theme"`
	Task     shellTask `json:"task"`
	FortName string    `json:"fort_name"`
	TurnOn   bool      `json:"turn_on"`
	// Shells is what the user can choose from, and Shared what "Save" shares again. Both are
	// of taskAccount.
	Shells *devicebridge.ShellState   `json:"shells,omitempty"`
	Shared []devicebridge.SharedShell `json:"shared,omitempty"`
	// Shell is that of taskAccess.
	Shell *shellInWindow `json:"shell,omitempty"`
}

type shellInWindow struct {
	LocalID string `json:"local_id"`
	Label   string `json:"label"`
}

// fortAnswer is passed on, as the page reads and explains it like the main one does.
type fortAnswer struct {
	Status int    `json:"status"`
	Body   string `json:"body"`
}

func (s *shellSetup) state(ctx context.Context) shellWindowState {
	out := shellWindowState{Theme: s.theme(ctx), Task: s.ask.task, FortName: s.ask.fortName, TurnOn: s.ask.turnOn}
	if s.ask.task == taskAccess {
		out.Shell = &shellInWindow{s.ask.shell.LocalID, s.ask.shell.Label}
		return out
	}
	out.Shells, out.Shared = s.bridge.Status().Shells, s.bridge.ShellsSharedWith(s.ask.fortID)
	return out
}

func (s *shellSetup) invoke(ctx context.Context, command string, args json.RawMessage) (any, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer context.AfterFunc(s.open, cancel)()
	var in struct {
		Account    string                   `json:"account"`
		Team       string                   `json:"team"`
		Recipients []devicebridge.Recipient `json:"recipients"`
	}
	if len(args) > 0 {
		d := json.NewDecoder(bytes.NewReader(args))
		d.DisallowUnknownFields()
		if d.Decode(&in) != nil {
			return nil, errors.New("the command has unreadable arguments")
		}
	}
	account, access := s.ask.task == taskAccount, s.ask.task == taskAccess
	var err error
	switch {
	case !slices.Contains(shellWindowCommands, command):
		return nil, errors.New("unknown command")
	case command == "shell_window_state":
		return s.state(ctx), nil
	// The names, for both.
	case command == "shell_window_agents":
		path := "/v1/agents"
		if in.Team != "" {
			path += "?team_id=" + url.QueryEscape(in.Team)
		}
		return s.read(ctx, path)
	case command == "shell_window_teams":
		return s.read(ctx, "/v1/directory/teams")
	case command == "shell_window_check" && account:
		if _, err := s.bridge.CheckShells(ctx); err != nil {
			return nil, err
		}
		return s.state(ctx), nil
	case command == "shell_window_save" && account:
		if err = s.share(ctx, s.ask, in.Account); err == nil {
			s.close()
		}
	case command == "shell_window_allowed" && access:
		return s.allowed(ctx)
	case command == "shell_window_add" && access:
		return s.add(ctx, in.Recipients)
	case command == "shell_window_remove" && access:
		return s.remove(ctx, in.Recipients)
	case command == "shell_window_close":
		s.close()
	default:
		return nil, errors.New("this window is for something else")
	}
	if err != nil {
		slog.Warn("shells: not saved", "command", command, "error", err)
	}
	return nil, err
}

func (s *shellSetup) read(ctx context.Context, path string) (any, error) {
	status, body, err := s.hive(ctx, http.MethodGet, path, nil)
	if err != nil {
		return nil, errFortAway
	}
	return fortAnswer{status, string(body)}, nil
}

var errFortAway = errors.New("Could not reach the Fort.") //nolint:staticcheck // for the user

// grants asks for Hive's list of who may use the shell, or changes it. Nexus goes by that list,
// and the bridge by the user's choice here: a shell needs both.
func (s *shellSetup) grants(ctx context.Context, method string, body []byte) ([]wire.Grantee, error) {
	path := "/v1/me/devices/" + devicebridge.ShellKind + "/" + url.PathEscape(s.ask.shell.Serial) + "/grants"
	status, answer, err := s.hive(ctx, method, path, body)
	switch {
	case err != nil:
		return nil, errFortAway
	case status == http.StatusUnauthorized:
		return nil, errors.New("You aren’t signed in to the Fort. Sign in and try again.") //nolint:staticcheck // for the user
	case status == http.StatusForbidden:
		return nil, errors.New("The Fort didn’t allow this. Sign in with your own account to manage your shells.") //nolint:staticcheck // for the user
	case status < 200 || status > 299:
		return nil, fmt.Errorf("Teams answered with an error (%d).", status) //nolint:staticcheck // for the user
	case method == http.MethodDelete:
		return nil, nil
	}
	all, err := wire.ReadDeviceGrants(answer)
	if err != nil {
		return nil, errors.New("Teams sent an answer that can’t be read.") //nolint:staticcheck // for the user
	}
	return all, nil
}

// allowed is who can use the shell now: those that the user chose here and that the fort lets in
// too. While the shell is off the fort isn't asked, as the question names it: then it is who
// gets it back.
func (s *shellSetup) allowed(ctx context.Context) ([]devicebridge.Recipient, error) {
	chosen := s.bridge.ShellRecipients(s.ask.fortID, s.ask.shell.LocalID)
	if !s.on() {
		return chosen, nil
	}
	all, err := s.grants(ctx, http.MethodGet, nil)
	if err != nil {
		return nil, err
	}
	// Somebody whom the user removed elsewhere would else be let in again with Hive's list alone.
	gone := slices.DeleteFunc(slices.Clone(chosen), func(r devicebridge.Recipient) bool { return slices.Contains(all, wire.Grantee(r)) })
	if len(gone) > 0 {
		if _, err := s.bridge.RemoveShellRecipients(ctx, s.ask.shell.LocalID, gone); err != nil {
			return nil, err
		}
	}
	return s.bridge.ShellRecipients(s.ask.fortID, s.ask.shell.LocalID), nil
}

func (s *shellSetup) on() bool {
	st := s.bridge.Status()
	return st.ShellsEnabled && slices.ContainsFunc(st.Devices, func(d devicebridge.DeviceStatus) bool {
		return d.LocalID == s.ask.shell.LocalID && d.Enabled
	})
}

// add turns the shell on for more, and for those who had it before: of those the page shows
// every one, unless it is on already. Without more it is only for the latter.
func (s *shellSetup) add(ctx context.Context, more []devicebridge.Recipient) (any, error) {
	get := slices.Clone(more)
	if !s.on() {
		get = append(get, s.bridge.ShellRecipients(s.ask.fortID, s.ask.shell.LocalID)...)
	}
	if len(get) == 0 || slices.ContainsFunc(get, func(r devicebridge.Recipient) bool { return !r.Valid() }) {
		return nil, devicebridge.ErrNobody
	}
	all, err := s.grants(ctx, http.MethodGet, nil)
	if err != nil {
		return nil, err
	}
	for _, r := range get {
		if g := wire.Grantee(r); !slices.Contains(all, g) {
			all = append(all, g)
		}
	}
	body, err := wire.PutDeviceGrants(all)
	if err != nil {
		return nil, err
	}
	if _, err := s.grants(ctx, http.MethodPut, body); err != nil {
		return nil, err
	}
	// Last, so that what the fort refused is not on.
	if _, err := s.bridge.ShareShell(s.ask.fortID, s.ask.shell.LocalID, more); err != nil {
		slog.Warn("shells: not shared", "error", err)
		return nil, err
	}
	return s.allowed(ctx)
}

// remove takes the shell away here first, so that it works without the fort too.
func (s *shellSetup) remove(ctx context.Context, gone []devicebridge.Recipient) (any, error) {
	if _, err := s.bridge.RemoveShellRecipients(ctx, s.ask.shell.LocalID, gone); err != nil {
		return nil, err
	}
	if !s.on() {
		return s.allowed(ctx) // the fort isn't told of a shell that is off, and it lets nobody in
	}
	all, err := s.grants(ctx, http.MethodGet, nil)
	if err != nil {
		return nil, err
	}
	all = slices.DeleteFunc(all, func(g wire.Grantee) bool { return slices.Contains(gone, devicebridge.Recipient(g)) })
	if len(all) == 0 {
		_, err = s.grants(ctx, http.MethodDelete, nil)
	} else {
		var body []byte
		if body, err = wire.PutDeviceGrants(all); err == nil {
			_, err = s.grants(ctx, http.MethodPut, body)
		}
	}
	if err != nil {
		return nil, err
	}
	return s.allowed(ctx)
}
