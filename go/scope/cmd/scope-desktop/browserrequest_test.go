// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/browserbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/nativemessaging"
	"github.com/Work-Fort/Scope/go/scope/internal/webview"
)

// desk is a browserRequest without a real window: one at most is open, and fronts counts
// how often it came to the front.
type desk struct {
	*browserRequest
	t *testing.T

	main   sync.Mutex // whoever has it is the main thread
	state  sync.Mutex
	open   bool
	fronts int
	height int
	broken error
}

func newDesk(t *testing.T, waiting func() []step) *desk {
	d := &desk{t: t}
	d.browserRequest = &browserRequest{waiting: waiting, theme: func(context.Context) string { return "light" }, answering: map[string]bool{},
		main: func(f func()) {
			go func() {
				d.main.Lock()
				defer d.main.Unlock()
				f()
			}()
		},
		show: func() error {
			d.state.Lock()
			defer d.state.Unlock()
			if d.broken != nil {
				return d.broken
			}
			d.open = true
			d.fronts++
			return nil
		},
		close: func() { d.set(false) },
		fit: func(height int) {
			d.state.Lock()
			defer d.state.Unlock()
			d.height = height
		}}
	return d
}

func (d *desk) set(open bool) {
	d.state.Lock()
	defer d.state.Unlock()
	d.open = open
}

// clickX is the window's own close button.
func (d *desk) clickX() {
	d.main.Lock()
	defer d.main.Unlock()
	d.set(false)
	d.closed()
}

func (d *desk) isOpen() bool {
	d.state.Lock()
	defer d.state.Unlock()
	return d.open
}

func (d *desk) call(command, args string) (any, error) {
	return d.invoke(d.t.Context(), command, json.RawMessage(args))
}

func (d *desk) question() (q question, asked bool) {
	d.t.Helper()
	got, err := d.call("browser_request_get", "")
	if err != nil {
		d.t.Fatal(err)
	}
	q, asked = got.(question)
	return q, asked
}

func (d *desk) answer(command, id string) error {
	b, _ := json.Marshal(map[string]string{"id": id})
	_, err := d.call(command, string(b))
	return err
}

func eventually(t *testing.T, what string, is func() bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); !is(); time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("never: " + what)
		}
	}
}

// asks waits until the open window asks about address.
func (d *desk) asks(address string) (q question) {
	d.t.Helper()
	eventually(d.t, "a question about "+address, func() bool {
		var asked bool
		q, asked = d.question()
		return asked && q.URL == address && d.isOpen()
	})
	return q
}

func (d *desk) closes() {
	d.t.Helper()
	eventually(d.t, "the window closes", func() bool { _, asked := d.question(); return !asked && !d.isOpen() })
}

// The main page runs the interfaces of the fort's services: none of them may answer.
func TestMainPageCantAnswerBrowserRequests(t *testing.T) {
	a := parts(t)
	can := a.host.Bootstrap().Capabilities
	for _, c := range browserRequestCommands {
		if _, err := a.answer(t.Context(), c, json.RawMessage(`{"id":"x"}`)); err == nil || slices.Contains(can, c) {
			t.Errorf("the main page may call %s", c)
		}
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s could be given to the main page", c)
				}
			}()
			a.route([]string{c}, a.answer)
		}()
	}
	if slices.ContainsFunc(can, func(c string) bool { return strings.HasPrefix(c, "browser_request") }) {
		t.Error("the main page has a command for it")
	}
	s, err := a.request.serve()
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	window, main := s.Bootstrap(), a.host.Bootstrap()
	if !slices.Equal(window.Capabilities, browserRequestCommands) || window.Origin == main.Origin || window.Token == main.Token {
		t.Errorf("the window's server: %v", window.Capabilities)
	}
	if _, err := a.request.invoke(t.Context(), openNewBrowser, nil); err == nil {
		t.Error("answered another window's command")
	}
}

func TestBrowserRequestOfASharedTab(t *testing.T) {
	b := runningApp(t)
	d := newDesk(t, b.waiting)
	b.onChange(d.refresh)
	x := share(t, b)
	f := newFort(t, b)
	id := f.device(true)
	c, _, start := x.begin(f)
	block := func(id, address string, kind nativemessaging.BlockKind) {
		t.Helper()
		origin, _ := browserbridge.OriginOf(address)
		x.say(&nativemessaging.Blocked{ShareID: "s1", BlockID: id, Kind: kind, Origin: origin, URL: address})
	}
	decided := func(block string, approved bool) {
		t.Helper()
		if m := hears[*nativemessaging.Decision](x); m.BlockID != block || m.Approved != approved {
			t.Fatalf("%+v", m)
		}
	}

	// "Don't allow".
	block("b1", pay+"/checkout?order=1", nativemessaging.BlockNavigation)
	q := d.asks(pay + "/checkout?order=1")
	if want := (question{ID: id + "/b1", Shared: true, Agent: "Ada", Origin: pay, URL: pay + "/checkout?order=1"}); q != want {
		t.Errorf("%+v", q)
	}
	if err := d.answer("browser_request_deny", q.ID); err != nil {
		t.Fatal(err)
	}
	decided("b1", false)
	d.closes()

	// The window's X is a no too.
	block("b2", pay+"/2", nativemessaging.BlockPopup)
	d.asks(pay + "/2")
	d.clickX()
	decided("b2", false)
	d.closes()

	// The step disappears.
	block("b3", pay+"/3", nativemessaging.BlockNavigation)
	d.asks(pay + "/3")
	x.say(&nativemessaging.BlockGone{ShareID: "s1", BlockID: "b3"})
	d.closes()

	// A newer one takes its place, and an answer to the old one is none to the new one.
	block("b4", pay+"/4", nativemessaging.BlockNavigation)
	old := d.asks(pay + "/4")
	fronts := d.fronts
	x.say(&nativemessaging.BlockGone{ShareID: "s1", BlockID: "b4"})
	block("b5", pay+"/5", nativemessaging.BlockNavigation)
	q = d.asks(pay + "/5")
	if d.fronts <= fronts {
		t.Error("the window didn't come to the front")
	}
	if err := d.answer("browser_request_allow", old.ID); err == nil {
		t.Error("answered what was gone")
	}
	x.quiet()
	if err := d.answer("browser_request_allow", q.ID); err != nil {
		t.Fatal(err)
	}
	decided("b5", true)
	d.closes()

	// Nobody told where the tab is now. "Allow any website" lets the step go on.
	block("b6", "https://news.example/", nativemessaging.BlockPopup)
	if q = d.asks("https://news.example/"); q.Current != "" {
		t.Errorf("claims that the tab is on %q", q.Current)
	}
	if err := d.answer("browser_request_allow_any", q.ID); err != nil {
		t.Fatal(err)
	}
	if p := hears[*nativemessaging.PolicyChange](x).Policy; !p.AllowAnyOrigin || !slices.Contains(p.ApprovedOrigins, pay) {
		t.Errorf("%+v", p)
	}
	d.closes()
	x.quiet()

	// The user stops sharing while a step of the next share waits.
	x.ends(uint64(start.SessionGeneration), browserbridge.CodeCancelled, nativemessaging.UserStopped)
	if _, err := c.Receive(); err == nil {
		t.Error("the agent wasn't told")
	}
	f.device(false)
	x.say(&nativemessaging.Share{ShareID: "s2", TargetOrigin: shop})
	f.device(true)
	f.open()
	s := hears[*nativemessaging.SessionStart](x)
	x.say(&nativemessaging.SessionReady{ShareID: "s2", SessionGeneration: s.SessionGeneration, TargetOrigin: shop})
	x.say(&nativemessaging.Blocked{ShareID: "s2", BlockID: "b7", Kind: nativemessaging.BlockNavigation, Origin: pay, URL: pay + "/7"})
	d.asks(pay + "/7")
	x.say(&nativemessaging.ShareEnded{ShareID: "s2", Reason: nativemessaging.UserStopped})
	d.closes()
}

func TestBrowserRequestOfAnIsolatedBrowser(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("there is no launcher for this system yet")
	}
	launcher := browserbridge.Launcher{Binary: os.Args[0], Dir: filepath.Join(t.TempDir(), "sessions"), Env: append(os.Environ(), chromeEnv+"=1")}
	b := newBrowsers(t.Context(), t.TempDir(), launcher, func(string) string { return "Ada" })
	t.Cleanup(b.close)
	d := newDesk(t, b.waiting)
	b.onChange(d.refresh)
	grant, err := b.isolated.Grants.Create(t.Context(), browserbridge.NewGrant{Origins: []string{shop}, Control: browserbridge.UntilRevoked()})
	if err != nil {
		t.Fatal(err)
	}
	f := newFort(t, b)
	f.device(true)
	c, err := browserbridge.Connect(f.open())
	if err != nil {
		t.Fatal(err)
	}
	try := func(id, address string) {
		t.Helper()
		if a := within(t, do(c, id, navigate(shop+"/redirect?to="+address)), "answer"); a.err != nil || a.Response.GetError().GetCode() != browserbridge.CodeOriginApprovalRequired {
			t.Fatalf("%+v", a)
		}
	}
	try("r1", pay+"/1")
	q := d.asks(pay + "/1")
	if q.Shared || q.Agent != "" || q.Current != shop || q.Origin != pay || !strings.HasPrefix(q.ID, grant.ID+"/") {
		t.Errorf("%+v", q)
	}
	d.clickX()
	d.closes()
	eventually(t, "closing the window denies the step", func() bool { _, waits := b.isolated.Session(grant.ID).Blocked(); return !waits })
	if b.isolated.Session(grant.ID).Origin(t.Context()) != shop {
		t.Error("the tab went there")
	}

	try("r2", pay+"/2")
	if err := d.answer("browser_request_allow", d.asks(pay+"/2").ID); err != nil {
		t.Fatal(err)
	}
	d.closes()
	if g, _ := b.isolated.Grants.Get(grant.ID); !slices.Contains(g.Origins, pay) || g.AllowAnyOrigin {
		t.Errorf("%+v", g)
	}

	try("r3", "https://news.example/")
	if err := d.answer("browser_request_allow_any", d.asks("https://news.example/").ID); err != nil {
		t.Fatal(err)
	}
	d.closes()
	if g, _ := b.isolated.Grants.Get(grant.ID); !g.AllowAnyOrigin {
		t.Errorf("%+v", g)
	}
	eventually(t, "the step goes on", func() bool { return b.isolated.Session(grant.ID).Origin(t.Context()) == "https://news.example" })
}

// The browser closes while the window asks.
func TestBrowserRequestEndsWithItsBrowser(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("there is no launcher for this system yet")
	}
	launcher := browserbridge.Launcher{Binary: os.Args[0], Dir: filepath.Join(t.TempDir(), "sessions"), Env: append(os.Environ(), chromeEnv+"=1")}
	b := newBrowsers(t.Context(), t.TempDir(), launcher, nil)
	t.Cleanup(b.close)
	d := newDesk(t, b.waiting)
	b.onChange(d.refresh)
	grant, err := b.isolated.Grants.Create(t.Context(), browserbridge.NewGrant{Origins: []string{shop}})
	if err != nil {
		t.Fatal(err)
	}
	f := newFort(t, b)
	f.device(true)
	c, err := browserbridge.Connect(f.open())
	if err != nil {
		t.Fatal(err)
	}
	<-do(c, "r1", navigate(shop+"/redirect?to="+pay))
	d.asks(pay)
	b.isolated.End(grant.ID)
	d.closes()
}

// fake is a list of steps that the test changes.
type fake struct {
	mu   sync.Mutex
	list []step
	said []string
	err  error
}

func (f *fake) waiting() []step { f.mu.Lock(); defer f.mu.Unlock(); return slices.Clone(f.list) }

func (f *fake) add(id, device string) {
	answer := func(how string) func(context.Context) error {
		return func(context.Context) error {
			f.mu.Lock()
			defer f.mu.Unlock()
			if f.err != nil {
				return f.err
			}
			f.said = append(f.said, how+" "+id)
			f.list = slices.DeleteFunc(f.list, func(s step) bool { return s.id == id })
			return nil
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.list = append(f.list, step{id: id, device: device, url: id,
		deny: answer("deny"), allow: answer("allow"), allowAny: answer("any")})
}

// Steps of several browsers are asked about one after the other.
func TestBrowserRequestsOneAtATime(t *testing.T) {
	f := &fake{}
	d := newDesk(t, f.waiting)
	f.add("a1", "a")
	d.refresh()
	d.asks("a1")
	f.add("b1", "b")
	d.refresh()
	time.Sleep(20 * time.Millisecond)
	d.asks("a1") // it isn't pushed aside
	d.clickX()
	d.asks("b1")
	f.mu.Lock()
	f.err = errors.New("disk full")
	f.mu.Unlock()
	if err := d.answer("browser_request_allow", "b1"); err == nil {
		t.Error("the failure isn't told")
	}
	d.asks("b1") // it can be tried again
	f.mu.Lock()
	f.err = nil
	f.mu.Unlock()
	if err := d.answer("browser_request_allow", "b1"); err != nil {
		t.Error(err)
	}
	d.closes()
	if !slices.Equal(f.said, []string{"deny a1", "allow b1"}) {
		t.Error(f.said)
	}

	// Without a window the step just goes on waiting.
	d.state.Lock()
	d.broken = errors.New("no display")
	d.state.Unlock()
	f.add("c1", "c")
	d.refresh()
	time.Sleep(20 * time.Millisecond)
	if len(f.waiting()) != 1 || d.isOpen() {
		t.Error("answered without the user")
	}
}

func TestBrowserRequestArguments(t *testing.T) {
	f := &fake{}
	d := newDesk(t, f.waiting)
	f.add("a1", "a")
	d.refresh()
	d.asks("a1")
	for _, args := range []string{``, `{}`, `{"id":""}`, `{"id":"a2"}`, `{"id":"a1","any":true}`, `[]`} {
		if _, err := d.call("browser_request_allow", args); err == nil {
			t.Errorf("%s: answered", args)
		}
	}
	if len(f.said) != 0 {
		t.Error(f.said)
	}
	for asked, want := range map[string]int{`{"height":377}`: 377, `{"height":-5}`: browserRequestMinHeight, `{"height":1000000}`: browserRequestMaxHeight} {
		if _, err := d.call("browser_request_fit", asked); err != nil || d.height != want {
			t.Errorf("%s: %d, %v", asked, d.height, err)
		}
	}
	if theme, err := d.call("browser_request_theme", ""); err != nil || theme != "light" {
		t.Error(theme, err)
	}
}

// serves tells whether the server of a window's page answers. That its port is open says
// less: the system takes connections before Serve runs, and a server that is closed by then
// leaves the port open until Serve notices.
func serves(t *testing.T, o webview.Options) bool {
	t.Helper()
	u, err := url.Parse(o.Page.Origin)
	if err != nil || u.Port() == "" {
		t.Fatalf("no server for the page: %q", o.Page.Origin)
	}
	c := http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}}
	resp, err := c.Get("http://" + net.JoinHostPort("127.0.0.1", u.Port()))
	if timeout, ok := errors.AsType[net.Error](err); ok && timeout.Timeout() {
		t.Fatal("the port is open, but nobody answers: ", err)
	}
	if err != nil {
		return false
	}
	resp.Body.Close() // refused, without the page's secrets
	return true
}

// The real showWindow and closeWindow of both windows, with only the system's window faked.
func TestWindowsWithServersOfTheirOwn(t *testing.T) {
	type opener = func(webview.Options) (*webview.Window, error)
	type parted struct {
		commands    []string
		use         func(opener)
		show        func() error
		close, end  func()
		ask         func() // something is shown
		asks        func() bool
		has, hasAny func() bool // both, or either, of window and server
	}
	for name, get := range map[string]func(*testing.T) parted{
		"browser request": func(t *testing.T) parted {
			r := &parts(t).request
			r.main = func(func()) {} // what waits isn't looked at again
			return parted{browserRequestCommands, func(o opener) { r.openWindow = o }, r.showWindow, r.closeWindow, r.end,
				func() {
					r.mu.Lock()
					defer r.mu.Unlock()
					r.shown = step{id: "a1", deny: func(context.Context) error { return nil }}
				},
				func() bool { r.mu.Lock(); defer r.mu.Unlock(); return r.shown.id != "" },
				func() bool { return r.window != nil && r.server != nil },
				func() bool { return r.window != nil || r.server != nil }}
		},
		"share files": func(t *testing.T) parted {
			f := &parts(t).fileShare
			return parted{shareFilesCommands, func(o opener) { f.openWindow = o }, func() error { return f.showWindow(true) }, f.closeWindow, f.end,
				func() { f.mu.Lock(); defer f.mu.Unlock(); f.draft = &fileDraft{tab: "t1"} },
				func() bool { f.mu.Lock(); defer f.mu.Unlock(); return f.draft != nil },
				func() bool { return f.window != nil && f.server != nil },
				func() bool { return f.window != nil || f.server != nil }}
		},
	} {
		t.Run(name, func(t *testing.T) {
			p := get(t)
			var opened []webview.Options
			open := func(o webview.Options) (*webview.Window, error) {
				if p.hasAny() {
					t.Error("there is a window or a server before this one is open")
				}
				if !serves(t, o) || o.Page.Token == "" || !slices.Equal(o.Page.Capabilities, p.commands) {
					t.Errorf("the page: %v, %v", o.Page, o.Page.Capabilities)
				}
				opened = append(opened, o)
				return &webview.Window{Options: o}, nil
			}
			last := func() webview.Options { return opened[len(opened)-1] }
			shows := func(windows int) {
				t.Helper()
				if err := p.show(); err != nil {
					t.Fatal(err)
				}
				if len(opened) != windows || !p.has() || !serves(t, last()) {
					t.Fatalf("%d windows, kept: %v", len(opened), p.has())
				}
			}
			nothing := func(why string) {
				t.Helper()
				if p.hasAny() || serves(t, last()) {
					t.Errorf("%s: the window or its server is still there", why)
				}
			}

			// It doesn't open.
			p.use(func(o webview.Options) (*webview.Window, error) {
				_, _ = open(o)
				return nil, errors.New("no display")
			})
			if err := p.show(); err == nil {
				t.Error("the failure isn't told")
			}
			nothing("not opened")

			// It is gone before open returns, with and without an error.
			for _, failure := range []error{errors.New("no WebView"), nil} {
				p.ask()
				p.use(func(o webview.Options) (*webview.Window, error) {
					w, _ := open(o)
					o.Closed()
					if failure != nil {
						return nil, failure
					}
					return w, nil
				})
				if err := p.show(); err == nil {
					t.Error("a window that is gone counts as open")
				}
				nothing("closed while it opened")
				if !p.asks() {
					t.Error("taken for the user's answer")
				}
			}

			// The user closes it. The second show finds it open.
			p.use(open)
			shows(4)
			shows(4)
			last().Closed()
			nothing("closed by the user")
			if p.asks() {
				t.Error("the user's close isn't noticed")
			}

			// WorkFort closes it, and the next one is there before it has gone.
			p.ask()
			shows(5)
			old := last()
			p.close()
			if p.hasAny() {
				t.Error("closed, but kept")
			}
			shows(6)
			old.Closed()
			if serves(t, old) || !p.has() || !serves(t, last()) || !p.asks() {
				t.Error("the old window's end isn't its own only")
			}

			// WorkFort ends, and the system's window after it.
			p.end()
			nothing("ended")
			last().Closed()
			p.end()
			p.close()
			if !p.asks() {
				t.Error("the end is taken for the user's answer")
			}
		})
	}
}
