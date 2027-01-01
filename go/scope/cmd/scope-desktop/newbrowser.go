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
	"github.com/Work-Fort/Scope/go/scope/internal/webview"
)

// The setup window for an isolated browser.
const (
	newBrowserTitle                         = "New Browser - WorkFort"
	newBrowserPage                          = "new-browser.html"
	newBrowserWidth, newBrowserHeight       = 560, 620
	newBrowserMinWidth, newBrowserMinHeight = 360, 360

	// openNewBrowser is all that the main page may do about it: show the window.
	openNewBrowser = "new_browser_open"
)

// newBrowserCommands are for the setup window only.
var newBrowserCommands = []string{"new_browser_theme", "new_browser_create", "new_browser_close"}

// hasIsolatedBrowsers: the setup window is offered.
const hasIsolatedBrowsers = hasDeviceBridge && browserbridge.Supported

// newBrowser is the window where the user sets up an isolated browser. As with review,
// it has a server of its own, so no fort's service can choose what agents may do. Its
// fields are the main thread's.
type newBrowser struct {
	app    *app
	window *webview.Window
	server *loopback.Server
}

// invokeMain answers the main page.
func (n *newBrowser) invokeMain(_ context.Context, command string, _ json.RawMessage) (any, error) {
	if command != openNewBrowser {
		return nil, errors.New("unknown command")
	}
	if n.app.browsers == nil || n.app.browsers.isolated == nil {
		return nil, errors.New("isolated browsers are not available")
	}
	n.open()
	return nil, nil
}

// open shows the window. One that is open already stays as it is.
func (n *newBrowser) open() {
	webview.Do(func() {
		if n.window != nil {
			n.window.Show()
			return
		}
		if err := n.create(); err != nil {
			slog.Error("new browser: can't open the window", "error", err)
			n.end()
		}
	})
}

func (n *newBrowser) create() (err error) {
	n.server, err = n.serve()
	if err != nil {
		return err
	}
	n.window, err = webview.Open(webview.Options{Title: newBrowserTitle, Page: n.server.Bootstrap(), HourCycle: n.app.cycle,
		Width: newBrowserWidth, Height: newBrowserHeight, MinWidth: newBrowserMinWidth, MinHeight: newBrowserMinHeight, Closed: n.end})
	return err
}

// serve starts the server of one window.
func (n *newBrowser) serve() (*loopback.Server, error) {
	s := &browserSetup{grants: n.app.browsers.isolated.Grants, now: time.Now, theme: n.app.host.Theme,
		adding: n.app.beforeNewBrowser, created: n.app.shareIsolated, close: n.close}
	return loopback.StartApproval(loopback.ApprovalPage(n.app.web, newBrowserPage), s.invoke, newBrowserCommands...)
}

func (n *newBrowser) end() {
	if n.server != nil {
		n.server.Close()
	}
	n.server, n.window = nil, nil
}

func (n *newBrowser) close() {
	webview.Do(func() {
		if n.window != nil {
			n.window.Close()
		}
	})
}

// browserSetup answers one setup window, which makes one browser at most.
type browserSetup struct {
	grants *browserbridge.Grants
	now    func() time.Time
	theme  func(context.Context) string
	// adding is called before the browser is made, which its error prevents.
	adding func() error
	// created is told the ID of the browser's grant.
	created func(id string)
	close   func()

	mu   sync.Mutex
	done bool
}

func (s *browserSetup) invoke(ctx context.Context, command string, args json.RawMessage) (any, error) {
	if !slices.Contains(newBrowserCommands, command) {
		return nil, errors.New("unknown command")
	}
	switch command {
	case "new_browser_theme":
		return s.theme(ctx), nil
	case "new_browser_create":
		id, err := s.create(ctx, args)
		if err != nil {
			slog.Warn("new browser: not created", "error", err)
			return nil, err
		}
		s.created(id)
	}
	s.close()
	return nil, nil
}

func (s *browserSetup) create(ctx context.Context, args json.RawMessage) (id string, err error) {
	var c browserChoices
	d := json.NewDecoder(bytes.NewReader(args))
	d.DisallowUnknownFields()
	if d.Decode(&c) != nil {
		return "", errors.New("the command has missing or unreadable arguments")
	}
	grant, err := c.grant(s.now())
	if err != nil {
		return "", err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.done {
		return "", errors.New("this window has made its browser")
	}
	if err := s.adding(); err != nil {
		return "", err
	}
	made, err := s.grants.Create(ctx, grant)
	if err != nil {
		return "", err
	}
	s.done = true
	return made.ID, nil
}

// browserChoices are what the user chose in the setup window.
type browserChoices struct {
	AnyWebsite     bool     `json:"any_website"`
	Websites       []string `json:"websites"`
	AllowDownloads bool     `json:"allow_downloads"`
	PlaceOrders    bool     `json:"place_orders"`
	// Term is a browserbridge.Term, and never empty.
	Term browserbridge.Term `json:"term"`
	// Until goes with TermUntil: a date and time of this computer's clock, as a
	// datetime-local field has it. The WebView may not know the right time zone.
	Until string `json:"until"`
}

// grant is what the choices allow. Grants.Create checks the websites.
func (c browserChoices) grant(now time.Time) (browserbridge.NewGrant, error) {
	var none browserbridge.NewGrant
	var policy browserbridge.Policy
	switch c.Term {
	case browserbridge.TermSession:
		policy = browserbridge.ThisSession()
	case browserbridge.TermUntilRevoked:
		policy = browserbridge.UntilRevoked()
	case browserbridge.TermUntil:
		end, err := localTime(c.Until)
		if err != nil {
			return none, err
		}
		if !end.After(now) {
			return none, errors.New("the end is in the past")
		}
		policy = browserbridge.UntilTime(end)
	default:
		return none, errors.New("unknown term")
	}
	if c.Until != "" && c.Term != browserbridge.TermUntil {
		return none, errors.New("only a term until a date has an end")
	}
	if c.AnyWebsite && len(c.Websites) > 0 {
		return none, errors.New("either any website or a list of them")
	}
	g := browserbridge.NewGrant{Origins: c.Websites, AllowAnyOrigin: c.AnyWebsite, AllowDownloads: c.AllowDownloads, Control: policy}
	if c.PlaceOrders {
		g.Ordering = policy
	}
	return g, nil
}

// localTime reads what a datetime-local field gives; seconds are optional there.
func localTime(s string) (time.Time, error) {
	for _, layout := range []string{"2006-01-02T15:04", "2006-01-02T15:04:05"} {
		if t, err := time.ParseInLocation(layout, s, time.Local); err == nil {
			return t, nil
		}
	}
	return time.Time{}, errors.New("not a date and time")
}
