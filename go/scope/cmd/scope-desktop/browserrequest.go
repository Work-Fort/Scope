// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/browserbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
	"github.com/Work-Fort/Scope/go/scope/internal/nativemessaging"
	"github.com/Work-Fort/Scope/go/scope/internal/webview"
)

// The window that asks about a step to another website.
const (
	browserRequestTitle = "Browser Request - WorkFort"
	browserRequestPage  = "browser-request.html"
	browserRequestWidth = 560
	// The height until the page has told its own, and what it can ask for.
	browserRequestHeight    = 430
	browserRequestMinHeight = 160
	browserRequestMaxHeight = 720
	browserRequestMinWidth  = 360

	// browserRequestChanged tells the page to ask again what waits.
	browserRequestChanged = "workfort:browser-request"

	// whereTime is how long a browser may take to say where its tab is.
	whereTime = 2 * time.Second
)

// browserRequestCommands are for that window only.
var browserRequestCommands = []string{"browser_request_theme", "browser_request_get", "browser_request_fit",
	"browser_request_deny", "browser_request_allow", "browser_request_allow_any"}

// step is a navigation or a popup to another website that waits for the user, in a
// shared tab or an isolated browser.
type step struct {
	id     string // of this one question, over all browsers
	device string
	shared bool
	agent  string // its name, or ""
	// origin is the website, and url the whole address: for the user's eyes only.
	origin, url string

	// at asks the browser which website its tab is on, or gives "". It is nil for a shared
	// tab: the extension doesn't tell where that is now, and an old answer may be wrong.
	at                    func(context.Context) string
	deny, allow, allowAny func(context.Context) error
}

// onChange sets what is called when waiting may give something else. f must not wait for
// anything. Call it before a browser connects.
func (b *browsers) onChange(f func()) { b.changed, b.tabs.changed = f, f }

// waiting is every step that waits for the user.
func (b *browsers) waiting() []step {
	out := b.tabs.waiting()
	if b.isolated == nil {
		return out
	}
	for _, g := range b.isolated.Grants.List() {
		s := b.isolated.Session(g.ID)
		if s == nil {
			continue
		}
		held, waits := s.Blocked()
		if !waits {
			continue
		}
		out = append(out, step{id: g.ID + "/" + held.ID, device: g.ID, origin: held.Origin, url: held.URL, at: s.Origin,
			deny:     func(context.Context) error { return s.Deny(held.ID) },
			allow:    func(ctx context.Context) error { return s.Approve(ctx, held.ID) },
			allowAny: func(ctx context.Context) error { return s.ApproveAnyOrigin(ctx, held.ID) },
		})
	}
	return out
}

func (s *sharedTabs) waiting() (out []step) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, t := range s.byID {
		t.mu.Lock()
		if t.blocked != nil && !t.ended {
			b := *t.blocked
			one := step{id: id + "/" + b.BlockID, device: id, shared: true, origin: b.Origin, url: b.URL,
				deny:  func(context.Context) error { return s.Decide(id, b.BlockID, false) },
				allow: func(context.Context) error { return s.Decide(id, b.BlockID, true) },
				allowAny: func(context.Context) error {
					if now, waits := s.Blocked(id); !waits || now.BlockID != b.BlockID {
						return nativemessaging.ErrNoBlock
					}
					return s.ApproveAnyOrigin(id)
				},
			}
			if t.live != nil {
				one.agent = t.live.agent
			}
			out = append(out, one)
		}
		t.mu.Unlock()
	}
	slices.SortFunc(out, func(a, b step) int { return bytes.Compare([]byte(a.id), []byte(b.id)) })
	return out
}

// browserRequest asks the user about the steps that wait, one at a time, in a window that
// is there only as long as one waits. As with review, the window has a server of its own,
// so no fort's service can answer.
type browserRequest struct {
	waiting func() []step
	theme   func(context.Context) string
	// main runs f on the main thread, later.
	main func(f func())
	// show opens the window, or tells the one that is open that the step is another, and
	// brings it to the front. close closes it. Both are for the main thread.
	show  func() error
	close func()
	fit   func(height int)
	// openWindow is webview.Open.
	openWindow func(webview.Options) (*webview.Window, error)

	mu    sync.Mutex
	shown step // without an id: none
	// answering are the steps with an answer on its way. They aren't asked about again.
	answering map[string]bool

	// These are the main thread's.
	app    *app
	window *webview.Window
	server *loopback.Server
}

func (r *browserRequest) init(a *app) {
	r.app, r.main, r.answering = a, webview.Do, map[string]bool{}
	r.waiting = func() []step { return a.browsers.waiting() }
	r.theme = func(ctx context.Context) string { return a.host.Theme(ctx) }
	r.openWindow = webview.Open
	r.show, r.close, r.fit = r.showWindow, r.closeWindow, r.fitWindow
}

// refresh makes the window fit what waits now. It returns at once.
func (r *browserRequest) refresh() { r.main(r.update) }

func (r *browserRequest) update() {
	list := r.waiting()
	r.mu.Lock()
	before := r.shown
	// The one that is shown stays until it is gone, as its answer may fail.
	list = slices.DeleteFunc(list, func(s step) bool { return r.answering[s.id] && s.id != before.id })
	r.shown = choose(list, before)
	now := r.shown
	r.mu.Unlock()
	switch {
	case now.id == before.id:
	case now.id == "":
		r.close()
	default:
		if err := r.show(); err != nil {
			slog.Error("browser request: can't open the window", "error", err)
			r.forget()
		}
	}
}

// choose keeps to the step that is shown as long as it waits, then to its browser.
func choose(list []step, shown step) step {
	for _, same := range []func(step) bool{
		func(s step) bool { return s.id == shown.id },
		func(s step) bool { return s.device == shown.device },
		func(step) bool { return true },
	} {
		if i := slices.IndexFunc(list, same); i >= 0 {
			return list[i]
		}
	}
	return step{}
}

// forget returns what was shown.
func (r *browserRequest) forget() step {
	r.mu.Lock()
	defer r.mu.Unlock()
	was := r.shown
	r.shown = step{}
	return was
}

// closed: the window is gone. If its step still waits, the user has closed it, which is a no.
func (r *browserRequest) closed() {
	was := r.forget()
	if was.id == "" {
		return
	}
	r.begin(was.id)
	go func() {
		defer r.done(was.id)
		if err := was.deny(context.Background()); err != nil && !settled(err) {
			slog.Warn("browser request: not denied", "error", err)
		}
	}()
}

// settled: somebody or something else was faster.
func settled(err error) bool {
	return errors.Is(err, nativemessaging.ErrNoBlock) || errors.Is(err, nativemessaging.ErrNoShare) || errors.Is(err, browserbridge.ErrNotHeld)
}

// begin is false when there is an answer to this step already.
func (r *browserRequest) begin(id string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.answering[id] {
		return false
	}
	r.answering[id] = true
	return true
}

func (r *browserRequest) done(id string) {
	r.mu.Lock()
	delete(r.answering, id)
	r.mu.Unlock()
	r.refresh()
}

// question is what the page shows.
type question struct {
	ID string `json:"id"`
	// Shared: a tab of the user's own Chrome. Else it is a browser for agents.
	Shared bool   `json:"shared"`
	Agent  string `json:"agent"`
	// Current is the website that the tab is on, or "" when that isn't certain, as in a shared tab.
	Current string `json:"current"`
	Origin  string `json:"origin"`
	URL     string `json:"url"`
}

func (r *browserRequest) invoke(ctx context.Context, command string, args json.RawMessage) (any, error) {
	if !slices.Contains(browserRequestCommands, command) {
		return nil, errors.New("unknown command")
	}
	r.mu.Lock()
	s := r.shown
	r.mu.Unlock()
	switch command {
	case "browser_request_theme":
		return r.theme(ctx), nil
	case "browser_request_get":
		if s.id == "" {
			return nil, nil
		}
		q := question{ID: s.id, Shared: s.shared, Agent: s.agent, Origin: s.origin, URL: s.url}
		if s.at != nil {
			ctx, cancel := context.WithTimeout(ctx, whereTime)
			defer cancel()
			q.Current = s.at(ctx)
		}
		return q, nil
	}
	var in struct {
		ID     string `json:"id"`
		Height int    `json:"height"`
	}
	d := json.NewDecoder(bytes.NewReader(args))
	d.DisallowUnknownFields()
	if d.Decode(&in) != nil {
		return nil, errors.New("the command has missing or unreadable arguments")
	}
	if command == "browser_request_fit" {
		r.fit(min(max(in.Height, browserRequestMinHeight), browserRequestMaxHeight))
		return nil, nil
	}
	// The answer is to what the user saw, not to what has taken its place.
	if in.ID == "" || in.ID != s.id || !r.begin(s.id) {
		return nil, errors.New("this step doesn't wait for an answer")
	}
	defer r.done(s.id)
	answer := map[string]func(context.Context) error{
		"browser_request_deny": s.deny, "browser_request_allow": s.allow, "browser_request_allow_any": s.allowAny}[command]
	// The window may close before the answer is there.
	if err := answer(context.WithoutCancel(ctx)); err != nil && !settled(err) {
		slog.Warn("browser request: not answered", "error", err)
		return nil, err
	}
	return nil, nil
}

func (r *browserRequest) serve() (*loopback.Server, error) {
	return loopback.StartApproval(loopback.ApprovalPage(r.app.web, browserRequestPage), r.invoke, browserRequestCommands...)
}

func (r *browserRequest) showWindow() error {
	if r.window != nil {
		r.window.Send(browserRequestChanged, nil)
		r.window.Show()
		return nil
	}
	server, err := r.serve()
	if err != nil {
		return err
	}
	var window *webview.Window
	gone := false
	window, err = r.openWindow(webview.Options{Title: browserRequestTitle, Page: server.Bootstrap(), HourCycle: r.app.cycle,
		Width: browserRequestWidth, Height: browserRequestHeight, MinWidth: browserRequestMinWidth, MinHeight: browserRequestMinHeight,
		Closed: func() {
			gone = true
			server.Close()
			// Only the user closes the window that is still ours: see closeWindow.
			if window != nil && r.window == window {
				r.window, r.server = nil, nil
				r.closed()
			}
		}})
	if err != nil {
		server.Close()
		return err
	}
	if gone { // already: nothing would ever close it again
		return errors.New("the window closed while it opened")
	}
	r.window, r.server = window, server
	r.window.Show() // in front of the browser
	return nil
}

func (r *browserRequest) closeWindow() {
	// It goes a moment later. What comes until then gets a window of its own.
	w := r.window
	r.window, r.server = nil, nil
	if w != nil {
		w.Close()
	}
}

func (r *browserRequest) fitWindow(height int) {
	r.main(func() {
		if r.window != nil {
			r.window.Resize(browserRequestWidth, height)
		}
	})
}

func (r *browserRequest) end() {
	if r.server != nil {
		r.server.Close()
	}
	r.server, r.window = nil, nil
}
