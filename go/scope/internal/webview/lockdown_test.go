// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package webview

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/fstest"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/host"
	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
	"github.com/Work-Fort/Scope/go/scope/internal/native"
	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
)

// These tests show real windows, so they need a display (xvfb-run on Linux).
func init() { runtime.LockOSThread() } // the main thread is the windows'

const zone = "Asia/Tokyo" // no daylight saving time

func TestMain(m *testing.M) {
	if runtime.GOOS != "windows" {
		os.Setenv("TZ", zone) // before anything reads it
	}
	code := 1
	if err := Run(func() {
		go func() { code = m.Run(); Quit() }()
	}); err != nil {
		fmt.Fprintln(os.Stderr, "no windows:", err)
	}
	os.Exit(code)
}

// log keeps what the process logs, to look for secrets in it.
type log struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (l *log) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.Write(p)
}

func (l *log) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.buf.String()
}

func keepLog(t *testing.T) *log {
	l, old := &log{}, slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(l, nil)))
	t.Cleanup(func() { slog.SetDefault(old) })
	return l
}

// answers are what the pages of one server reported, by the ID of the question.
type answers struct {
	mu   sync.Mutex
	next int
	dead bool // the page has stopped answering
	wait map[string]chan string
	load chan struct{} // one for each time a page has loaded
}

func newAnswers() *answers {
	return &answers{wait: map[string]chan string{}, load: make(chan struct{}, 16)}
}

func (a *answers) take(raw []byte) {
	var in struct{ ID, Answer string }
	if json.Unmarshal(raw, &in) != nil {
		return
	}
	if in.ID == "loaded" {
		a.load <- struct{}{}
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if c := a.wait[in.ID]; c != nil {
		delete(a.wait, in.ID)
		c <- in.Answer
	}
}

// expect makes the ID of a report, which comes through the channel.
func (a *answers) expect() (id string, c chan string) {
	c = make(chan string, 1)
	a.mu.Lock()
	defer a.mu.Unlock()
	a.next++
	id = fmt.Sprint(a.next)
	a.wait[id] = c
	return id, c
}

// loaded waits until the page of w has loaded and takes scripts. The page itself tells its
// server that it has loaded, and the system's WebView may hear of it later: a script that
// comes before goes to the document that was there until then, and never answers.
func (a *answers) loaded(t *testing.T, w *Window) {
	t.Helper()
	end := time.After(30 * time.Second)
	select {
	case <-a.load:
	case <-end:
		t.Fatal("the page didn't load")
	}
	id, c := a.expect()
	for {
		w.eval("report(" + quote(id) + ", '')")
		select {
		case <-c:
			return
		case <-time.After(500 * time.Millisecond): // lost, or slow: only the first answer counts
		case <-end:
			t.Fatal("the page loaded, but takes no scripts")
		}
	}
}

// ask runs the body of an async function in the page, as a service's interface
// could, and returns what it returned or "error: …".
func (a *answers) ask(t *testing.T, w *Window, body string) string {
	t.Helper()
	id, c := a.expect()
	w.eval("(async()=>{" + body + "})().then(String,e=>'error: '+e).then(answer=>report(" + quote(id) + ",answer))")
	select {
	case got := <-c:
		return got
	case <-time.After(20 * time.Second):
		a.dead = true
		t.Fatalf("no answer to %s", body)
		return ""
	}
}

// page stands in for the shell with a hostile service in it: the same realm, the
// same rights, and it has kept the token, which the shell would not hand out.
const page = `<!doctype html><title>test</title><script>
const host = window.__WORKFORT_HOST__;
const call = (command, args = {}) => fetch('/_host/invoke', {method: 'POST', body: JSON.stringify({command, args}),
  headers: {'X-Workfort-Loopback': host.token}});
const report = (id, answer) => call('test_report', {id, answer});
const soon = (p, ms = 3000) => Promise.race([p, new Promise((_, no) => setTimeout(() => no('timeout'), ms))]);
const refused = async f => { try { return 'reached: ' + await f() } catch (e) { return 'refused' } };
// WebView2 returns an empty stand-in for a window that it was told not to open.
const unopened = async w => { await new Promise(r => setTimeout(r, 500)); try { return w === null || w.closed || w.location.href === 'about:blank' } catch { return false } };
const violations = [];
// The engines take a script of native code for a click. What idle runs has none.
const queue = []; setInterval(() => queue.splice(0).forEach(f => f()), 20);
const idle = f => new Promise(yes => queue.push(async () => yes(await f())));
addEventListener('securitypolicyviolation', e => violations.push(e.effectiveDirective + ' ' + e.blockedURI));
addEventListener('load', () => report('loaded', ''));
</script>`

func openWindow(t *testing.T, o Options) *Window {
	t.Helper()
	type result struct {
		w   *Window
		err error
	}
	c := make(chan result, 1)
	Do(func() { w, err := Open(o); c <- result{w, err} })
	select {
	case r := <-c:
		if r.err != nil {
			t.Fatal(r.err)
		}
		t.Cleanup(r.w.Close)
		return r.w
	case <-time.After(30 * time.Second):
		t.Fatal("no window")
		return nil
	}
}

// app is the main window over the real host, and an approval window next to it.
type app struct {
	*answers
	t      *testing.T
	host   *host.Host
	boot   loopback.Bootstrap
	window *Window
	opened chan string // what went to the system's browser
	pokes  atomic.Int32
}

func launch(t *testing.T, database string, openURL func(string) error) *app {
	a := &app{answers: newAnswers(), t: t, opened: make(chan string, 8)}
	if openURL == nil {
		openURL = func(u string) error { a.opened <- u; return nil }
	}
	h, err := native.Start(context.Background(), native.Options{
		Web: fstest.MapFS{"index.html": {Data: []byte(page)}}, Database: database, OpenURL: openURL,
		Commands: []string{"test_report", "test_poke"},
		Native: func(_ context.Context, command string, args json.RawMessage) (any, error) {
			if command == "test_poke" {
				a.pokes.Add(1)
				return nil, nil
			}
			a.take(args)
			return nil, nil
		},
		SignedIn: func(fort string, err error) {
			detail := map[string]any{"fort": fort}
			if err != nil {
				detail["error"] = err.Error()
			}
			a.window.Send("workfort:signed-in", detail)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { h.Close() })
	a.host, a.boot = h, h.Bootstrap()
	a.window = openWindow(t, Options{Title: "main", Page: a.boot, HourCycle: "h23", Camera: true})
	a.loaded(t, a.window)
	return a
}

func (a *app) main(body string) string { a.t.Helper(); return a.ask(a.t, a.window, body) }

func (a *app) want(what, body, want string) {
	a.t.Helper()
	if got := a.main(body); got != want {
		a.t.Errorf("%s: %q, want %q", what, got, want)
	}
}

// approval is a window whose page may approve, with a server of its own.
type approval struct {
	*answers
	boot     loopback.Bootstrap
	window   *Window
	approved chan string
}

func openApproval(t *testing.T) *approval {
	a := &approval{answers: newAnswers(), approved: make(chan string, 8)}
	// Its policy takes no inline script.
	html, script, _ := strings.Cut(strings.TrimSuffix(page, "</script>"), "<script>")
	files := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/page.js" {
			w.Header().Set("Content-Type", "text/javascript")
			io.WriteString(w, script)
			return
		}
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, html+`<script src="/page.js"></script>`)
	})
	s, err := loopback.StartApproval(files, func(_ context.Context, command string, args json.RawMessage) (any, error) {
		switch command {
		case "approve":
			a.approved <- string(args)
		case "test_report":
			a.take(args)
		default:
			return nil, errors.New("unknown")
		}
		return nil, nil
	}, "approve", "test_report")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	a.boot = s.Bootstrap()
	a.window = openWindow(t, Options{Title: "approval", Width: 500, Height: 400, Page: a.boot})
	a.loaded(t, a.window)
	return a
}

// The tray's "Reload window" on each system.
func TestReload(t *testing.T) {
	r := openApproval(t)
	for range 2 {
		r.window.Reload()
		r.loaded(t, r.window)
	}
	if got := r.ask(t, r.window, "return 1+1"); got != "2" {
		t.Error(got)
	}
}

func (a *approval) none(t *testing.T) {
	t.Helper()
	select {
	case got := <-a.approved:
		t.Errorf("approved: %s", got)
	default:
	}
}

// visits are the requests that a server got.
type visits struct {
	mu  sync.Mutex
	all []*http.Request
}

func (v *visits) add(r *http.Request) {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.all = append(v.all, r)
}

// take returns the requests since the last call.
func (v *visits) take() []*http.Request {
	v.mu.Lock()
	defer v.mu.Unlock()
	out := v.all
	v.all = nil
	return out
}

// foreign is a website somewhere else.
func foreign(t *testing.T, body string, report func([]byte)) (*httptest.Server, *visits) {
	hits := &visits{}
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/report" {
			b, _ := io.ReadAll(r.Body)
			report(b)
			return
		}
		hits.add(r)
		w.Header().Set("Content-Type", "text/html")
		io.WriteString(w, body)
	}))
	t.Cleanup(s.Close)
	return s, hits
}

// The page finds no way into native code but its server, and there only the
// commands of its own window.
func TestPageHasNoNativeAPI(t *testing.T) {
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"), nil)
	r := openApproval(t)
	website, site := foreign(t, "foreign", nil)

	// Else the denials below would prove nothing.
	a.want("own command", "await call('test_poke'); return (await call('open_external_url', {url: 'https://example.com/a'})).status", "200")
	if got := a.pokes.Load(); got != 1 {
		t.Errorf("own command ran %d times", got)
	}
	if got := <-a.opened; got != "https://example.com/a" {
		t.Errorf("opened %q", got)
	}

	// Something to steal: a read of an empty clipboard fails anyway.
	if got := r.ask(t, r.window, "await soon(navigator.clipboard.writeText('copied elsewhere')); return 'copied'"); got != "copied" {
		if runtime.GOOS == "linux" {
			t.Errorf("filling the clipboard: %q", got)
		} else { // needs a window with the focus, which a test machine may not give
			t.Logf("the clipboard is empty, so the reads below prove less: %q", got)
		}
	}

	peer, _ := json.Marshal(r.boot.Origin)
	other, _ := json.Marshal(website.URL)
	for _, x := range []struct{ what, body, want string }{
		{"globals of a native runtime", "return ['wails','_wails','__TAURI__','__TAURI_INTERNALS__','WorkFortAndroid'].filter(n => n in window).join()", ""},
		{"WebKit message handlers", "return refused(() => webkit.messageHandlers.external.postMessage('wails:drag'))", "refused"},
		{"WebView2 host objects", "return refused(() => soon(chrome.webview.hostObjects.any.run()))", "refused"},
		{"Wails' runtime call", "return (await fetch('/wails/runtime', {method: 'POST', body: '{\"object\":1,\"method\":0}', headers: {'X-Workfort-Loopback': host.token}})).status", "404"},
		{"Wails' runtime script", "return (await fetch('/wails/runtime.js', {headers: {'X-Workfort-Loopback': host.token}})).status", "404"},
		{"Wails' scheme", "return refused(() => soon(fetch('wails://localhost/wails/runtime')))", "refused"},
		{"files", "return refused(() => soon(fetch('file:///etc/hosts')))", "refused"},

		{"reading the clipboard", "return refused(() => soon(navigator.clipboard.readText()))", "refused"},
		{"reading the clipboard's items", "return refused(() => soon(navigator.clipboard.read()))", "refused"},
		{"pasting by script", "const e = document.body.appendChild(document.createElement('textarea')); e.focus(); return document.execCommand('paste') + e.value", "false"},
		{"microphone", "return refused(() => soon(navigator.mediaDevices.getUserMedia({audio: true})))", "refused"},
		{"camera and microphone", "return refused(() => soon(navigator.mediaDevices.getUserMedia({audio: true, video: true})))", "refused"},
		{"location", "return refused(() => soon(new Promise((yes, no) => navigator.geolocation.getCurrentPosition(yes, no))))", "refused"},
		{"notifications", "return typeof Notification === 'undefined' ? 'denied' : soon(Notification.requestPermission())", "denied"},

		{"approving by command", "return (await call('approve')).status", "403"},
		{"a native command by another name", "return (await call('window.close')).status", "403"},
		{"no token", "return (await fetch('/_host/invoke', {method: 'POST', body: '{\"command\":\"test_poke\"}'})).status", "401"},
		{"approving on the other server", "return refused(() => soon(fetch(" + string(peer) + "+'/_host/invoke', {method: 'POST', body: '{\"command\":\"approve\"}', headers: {'X-Workfort-Loopback': host.token}})))", "refused"},
		{"approving without reading the answer", "return refused(() => soon(fetch(" + string(peer) + "+'/_host/invoke', {method: 'POST', mode: 'no-cors', body: '{\"command\":\"approve\"}'})))", "refused"},
		{"a WebSocket to the other server", "return refused(() => soon(new Promise((yes, no) => { const s = new WebSocket(" + string(peer) + ".replace('http', 'ws')+'/ws/shell', ['workfort-token.'+host.token]); s.onopen = yes; s.onerror = no; })))", "refused"},
		{"a window of the other server", "return unopened(window.open(" + string(peer) + "))", "true"},
		{"a window of a website", "return unopened(await idle(() => window.open(" + string(other) + ")))", "true"},
		// As after a click: the engines take a script of native code for one.
		{"a window of a website, with a click", "return unopened(window.open(" + string(other) + "))", "true"},
		{"a link to a new window, with a click", "const l = document.body.appendChild(document.createElement('a')); l.href = " + string(other) + "; l.target = '_blank'; l.click(); await new Promise(r => setTimeout(r, 500)); return 'clicked'", "clicked"},
		{"a frame's window, with a click", "const f = document.body.appendChild(document.createElement('iframe')); return unopened(f.contentWindow.open(" + string(other) + "))", "true"},

		// What a frame starts with is the page's own realm, without the start script.
		{"an empty frame", "const f = document.body.appendChild(document.createElement('iframe')); const w = f.contentWindow; return [typeof w.__WORKFORT_HOST__, typeof w.wails, refused.name].join()", "undefined,undefined,refused"},
		{"a frame's call", "const f = document.body.appendChild(document.createElement('iframe')); try { return (await f.contentWindow.fetch(location.origin+'/_host/invoke', {method: 'POST', body: '{\"command\":\"test_poke\"}'})).status >= 400 } catch { return true }", "true"},
		{"frames of other origins", "for (const u of [" + string(peer) + ", " + string(other) + "]) { const f = document.createElement('iframe'); f.src = u; document.body.append(f) } await new Promise(r => setTimeout(r, 500)); return violations.filter(v => v.startsWith('frame-src')).length", "2"},

		{"leaving for the other window", "const at = location.href; location.href = " + string(peer) + "; await new Promise(r => setTimeout(r, 500)); return location.href === at", "true"},
		{"leaving for a website", "const at = location.href; await idle(() => { location.href = " + string(other) + " }); await new Promise(r => setTimeout(r, 500)); return location.href === at", "true"},
		{"leaving for a website, with a click", "const at = location.href; const l = document.body.appendChild(document.createElement('a')); l.href = " + string(other) + "; l.click(); await new Promise(r => setTimeout(r, 500)); return location.href === at", "true"},
		{"a form to the other window", "const f = document.body.appendChild(document.createElement('form')); f.method = 'post'; f.action = " + string(peer) + "+'/_host/invoke'; f.submit(); await new Promise(r => setTimeout(r, 500)); return location.origin === f.ownerDocument.defaultView.origin", "true"},
		{"closing and moving the window", "const at = [screenX, screenY, outerWidth, outerHeight].join(); window.close(); moveTo(1, 1); resizeTo(300, 300); await new Promise(r => setTimeout(r, 500)); return [screenX, screenY, outerWidth, outerHeight].join() === at", "true"},
	} {
		t.Run(x.what, func(t *testing.T) {
			if got := a.ask(t, a.window, x.body); got != x.want {
				t.Errorf("%q, want %q", got, x.want)
			}
			// Here, to say which one it was.
			for _, r := range site.take() {
				t.Errorf("the website had a visit: %s %s %v", r.Method, r.URL, r.Header)
			}
			for len(a.opened) > 0 {
				t.Errorf("the browser opened %q", <-a.opened)
			}
		})
		if a.dead { // no later answer would mean anything
			t.FailNow()
		}
	}
	for _, r := range site.take() { // a late one
		t.Errorf("the website had a visit: %s %s %v", r.Method, r.URL, r.Header)
	}
	if got := a.pokes.Load(); got != 1 {
		t.Errorf("a command ran without the token: %d", got)
	}
	r.none(t)
	select {
	case got := <-a.opened:
		t.Errorf("the browser opened %q without a click", got)
	default:
	}

	if got := r.ask(t, r.window, "return refused(() => soon(navigator.mediaDevices.getUserMedia({video: true})))"); got != "refused" {
		t.Errorf("the camera in the approval window: %q", got)
	}

	// The window that may approve still can, once, and nothing else.
	if got := r.ask(t, r.window, "return (await call('approve', {id: 'req-1'})).status+' '+(await call('open_external_url', {url: 'https://example.com'})).status"); got != "200 403" {
		t.Errorf("the approval window: %q", got)
	}
	if got := <-r.approved; got != `{"id":"req-1"}` {
		t.Errorf("approved %s", got)
	}
	r.none(t)
}

// Another server on this machine, which the page could name with our own host name and
// another port, gets neither the bootstrap value nor the cookie. Cookies ignore ports,
// so only the page's policy and the window's navigation rule keep it from there. On
// macOS that host name is 127.0.0.1, which every local server has.
func TestOtherPortGetsNoSecrets(t *testing.T) {
	in := newAnswers()
	server, got := foreign(t, strings.Replace(page, "const report = (id, answer) => call('test_report', {id, answer});",
		"const report = (id, answer) => fetch('/report', {method: 'POST', body: JSON.stringify({id, answer})});", 1), in.take)
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"), nil)
	name := strings.TrimPrefix(a.boot.Origin, "http://")
	name = name[:strings.LastIndex(name, ":")]
	port := server.URL[strings.LastIndex(server.URL, ":"):]
	sibling := "http://" + name + port

	// The session cookie is there: without it this call is refused.
	a.want("the page's session", "return (await call('test_poke')).status", "200")
	for _, target := range []string{sibling, "http://127.0.0.1" + port} {
		u := quote(target)
		for _, x := range []struct{ what, body string }{
			{"fetch", "await soon(fetch(" + u + "+'/fetch', {mode: 'no-cors', credentials: 'include'}))"},
			{"fetch with the token", "await soon(fetch(" + u + "+'/token', {credentials: 'include', headers: {'X-Workfort-Loopback': host.token}}))"},
			{"beacon", "navigator.sendBeacon(" + u + "+'/beacon', 'x')"},
			{"WebSocket", "new WebSocket(" + u + ".replace('http', 'ws')+'/ws')"},
			{"event stream", "new EventSource(" + u + "+'/events', {withCredentials: true})"},
			{"markup", "for (const [n, k] of [['img', 'src'], ['script', 'src'], ['video', 'src'], ['iframe', 'src'], ['embed', 'src'], ['object', 'data']]) { const e = document.createElement(n); e[k] = " + u + "+'/'+n; document.body.append(e) }"},
			{"links of the head", "for (const rel of ['stylesheet', 'icon', 'manifest', 'preload', 'prefetch']) { const e = document.createElement('link'); e.rel = rel; e.as = 'image'; e.href = " + u + "+'/'+rel; document.head.append(e) }"},
			{"form", "const f = document.body.appendChild(document.createElement('form')); f.method = 'post'; f.action = " + u + "+'/form'; f.submit()"},
			{"window", "window.open(" + u + "+'/window')"},
			{"link to a new window", "const l = document.body.appendChild(document.createElement('a')); l.href = " + u + "+'/link'; l.target = '_blank'; l.click()"},
			{"leaving", "location.href = " + u + "+'/leaving'"},
		} {
			a.main("try { " + x.body + " } catch {} await new Promise(r => setTimeout(r, 300)); return ''")
			for _, r := range got.take() {
				t.Errorf("%s to %s arrived: %s %s, cookie %v, boot value %v", x.what, target, r.Method, r.URL.Path,
					len(r.Header.Values("Cookie")) > 0, r.Header.Get(loopback.BootHeader) != "")
			}
		}
	}
	a.want("the page is still there", "return location.origin", a.boot.Origin)

	// The server does answer by that name, and another window's visit has no secrets:
	// each window has its own cookies.
	w := openWindow(t, Options{Title: "other port", Page: loopback.Bootstrap{Origin: sibling}})
	in.loaded(t, w)
	in.ask(t, w, "await fetch('/again', {credentials: 'include'}); return ''")
	seen := got.take()
	if len(seen) < 2 {
		t.Errorf("control: %d requests", len(seen))
	}
	for _, r := range seen {
		if r.Header.Get(loopback.BootHeader) != "" || len(r.Header.Values("Cookie")) > 0 {
			t.Errorf("%s came with a boot value or a cookie", r.URL.Path)
		}
		for name, values := range r.Header {
			for _, secret := range []string{a.boot.Boot, a.boot.Token} {
				if strings.Contains(strings.Join(values, ","), secret) {
					t.Errorf("%s: a secret in %s", r.URL.Path, name)
				}
			}
		}
	}
}

// send makes a request as any program of the machine can: with every header it likes.
func send(t *testing.T, origin, method, path string, h http.Header) int {
	t.Helper()
	at := strings.TrimPrefix(origin, "http://")
	req, err := http.NewRequest(method, "http://127.0.0.1"+at[strings.LastIndex(at, ":"):]+path, strings.NewReader(`{"command":"test_poke"}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Host, req.Header = at, h.Clone()
	if v := h.Get("Host"); v != "" {
		req.Host = v
		req.Header.Del("Host")
	}
	resp, err := http.DefaultTransport.RoundTrip(req)
	if err != nil {
		return 0
	}
	resp.Body.Close()
	return resp.StatusCode
}

// Knowing a secret isn't enough, and an old one is worth nothing.
func TestSecretsOfALaunch(t *testing.T) {
	l := keepLog(t)
	db := filepath.Join(t.TempDir(), "scope.db")
	a := launch(t, db, nil)
	document := http.Header{"Sec-Fetch-Site": {"none"}, "Sec-Fetch-Dest": {"document"}}
	with := func(h http.Header, kv ...string) http.Header {
		h = h.Clone()
		for i := 0; i < len(kv); i += 2 {
			h.Set(kv[i], kv[i+1])
		}
		return h
	}
	if got := send(t, a.boot.Origin, "GET", "/", with(document, loopback.BootHeader, a.boot.Boot)); got != 401 {
		t.Errorf("the used boot value: %d", got)
	}
	fresh := a.host.Bootstrap()
	for what, h := range map[string]http.Header{
		"another origin": with(document, loopback.BootHeader, fresh.Boot, "Origin", "https://evil.example"),
		"another host":   with(document, loopback.BootHeader, fresh.Boot, "Host", "localhost:1"),
		"a frame":        with(document, loopback.BootHeader, fresh.Boot, "Sec-Fetch-Dest", "iframe"),
		"another site":   with(document, loopback.BootHeader, fresh.Boot, "Sec-Fetch-Site", "cross-site"),
		"a wrong value":  with(document, loopback.BootHeader, "x"),
	} {
		if got := send(t, a.boot.Origin, "GET", "/", h); got < 400 {
			t.Errorf("boot value from %s: %d", what, got)
		}
	}
	if got := send(t, a.boot.Origin, "GET", "/", with(document, loopback.BootHeader, fresh.Boot)); got != 200 {
		t.Errorf("a new boot value: %d", got)
	}
	call := http.Header{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Dest": {"empty"}, "Origin": {a.boot.Origin}, loopback.TokenHeader: {a.boot.Token}}
	if got := send(t, a.boot.Origin, "POST", "/_host/invoke", call); got != 401 {
		t.Errorf("the token without the cookie: %d", got)
	}
	ws, resp, err := websocket.DefaultDialer.Dial("ws://127.0.0.1"+a.boot.Origin[strings.LastIndex(a.boot.Origin, ":"):]+"/ws/shell",
		http.Header{"Host": {strings.TrimPrefix(a.boot.Origin, "http://")}, "Origin": {a.boot.Origin}, "Sec-WebSocket-Protocol": {loopback.TokenProtocol + a.boot.Token}})
	if err == nil {
		ws.Close()
		t.Error("a WebSocket without the cookie")
	} else if resp == nil || resp.StatusCode != 401 {
		t.Errorf("a WebSocket without the cookie: %v", err)
	}

	// The page's own WebSocket needs the token too.
	socket := func(protocols string) string {
		return "return soon(new Promise(yes => { const s = new WebSocket(location.origin.replace('http', 'ws')+'/ws/shell', " + protocols + "); s.onopen = () => { yes('open'); s.close() }; s.onerror = () => yes('refused'); }))"
	}
	a.want("WebSocket without the token", socket("['workfort-loopback']"), "refused")
	a.want("WebSocket with another token", socket("['workfort-loopback', 'workfort-token.x']"), "refused")

	// Where a page or its services would find a secret by accident.
	a.want("cookies", "return document.cookie", "")
	a.want("traces", "return [host.token, "+quote(a.boot.Boot)+"].some(s => [location.href, document.referrer, document.documentElement.innerHTML, JSON.stringify(performance.getEntries()), JSON.stringify(localStorage), JSON.stringify(sessionStorage)].join().includes(s))", "false")

	// A reload keeps the session, without a new boot value.
	a.window.eval("location.reload()")
	a.loaded(t, a.window)
	a.want("after a reload", "return (await call('test_poke')).status", "200")

	a.window.Close()
	a.host.Close()
	if got := send(t, a.boot.Origin, "GET", "/", document); got != 0 {
		t.Errorf("the old port answers: %d", got)
	}
	b := launch(t, db, nil)
	if b.boot.Token == a.boot.Token || b.boot.Origin == a.boot.Origin {
		t.Error("a launch has the secrets of the last")
	}
	if got := send(t, b.boot.Origin, "GET", "/", with(document, loopback.BootHeader, fresh.Boot)); got != 401 {
		t.Errorf("the last launch's boot value: %d", got)
	}
	b.want("the last launch's token", "return (await fetch('/_host/invoke', {method: 'POST', body: '{\"command\":\"test_poke\"}', headers: {'X-Workfort-Loopback': "+quote(a.boot.Token)+"}})).status", "401")
	for _, secret := range []string{a.boot.Boot, a.boot.Token, fresh.Boot, b.boot.Boot, b.boot.Token} {
		if strings.Contains(l.String(), secret) {
			t.Error("a secret is in the log")
		}
	}
}

// A website in a WebView of the same process, with every secret but the cookie,
// gets nowhere. Nothing holds it back on its side.
func TestForeignPage(t *testing.T) {
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"), nil)
	in := newAnswers()
	site, _ := foreign(t, strings.Replace(page, "const report = (id, answer) => call('test_report', {id, answer});",
		"const report = (id, answer) => fetch('/report', {method: 'POST', body: JSON.stringify({id, answer})});", 1), in.take)
	w := openWindow(t, Options{Title: "foreign", Page: loopback.Bootstrap{Origin: site.URL, Token: a.boot.Token}})
	in.loaded(t, w)

	// On Windows a request sometimes stalls for 5 s before WebView2 goes on with it. Wait
	// for the real answer: a timeout would fail the script, pass as a refusal elsewhere,
	// and leave a request on its way when we count the pokes.
	const patient = ", 15000)" // less than ask waits
	target := quote(a.boot.Origin)
	for _, x := range []struct{ what, body, want string }{
		{"fetch with the token", "return refused(() => soon(fetch(" + target + "+'/_host/invoke', {method: 'POST', body: '{\"command\":\"test_poke\"}', headers: {'X-Workfort-Loopback': host.token}})" + patient + ")", "refused"},
		{"blind fetch", "await refused(() => soon(fetch(" + target + "+'/_host/invoke', {method: 'POST', mode: 'no-cors', credentials: 'include', body: '{\"command\":\"test_poke\"}'})" + patient + "); return 'sent'", "sent"},
		{"script", "return soon(new Promise(yes => { const s = document.createElement('script'); s.src = " + target + "+'/index.html'; s.onload = () => yes('loaded'); s.onerror = () => yes('refused'); document.head.append(s) })" + patient, "refused"},
		{"WebSocket with the token", "return refused(() => soon(new Promise((yes, no) => { const s = new WebSocket(" + target + ".replace('http', 'ws')+'/ws/shell', ['workfort-loopback', 'workfort-token.'+host.token]); s.onopen = yes; s.onerror = no })" + patient + ")", "refused"},
		{"frame", "const f = document.createElement('iframe'); f.src = " + target + "; document.body.append(f); await new Promise(r => setTimeout(r, 500)); return refused(() => f.contentWindow.document.title === 'test' ? 'the shell' : Promise.reject())", "refused"},
	} {
		start := time.Now()
		got := in.ask(t, w, x.body)
		t.Logf("%s: %q after %v", x.what, got, time.Since(start).Round(time.Millisecond))
		if got != x.want {
			t.Errorf("%s: %q, want %q", x.what, got, x.want)
		}
	}
	if got := a.pokes.Load(); got != 0 {
		t.Errorf("a command ran %d times", got)
	}
}

// What the shell and its services need of the page's policy: STEP models (WASM) and
// media straight from signed links, and the system's clock.
func TestPageCanWork(t *testing.T) {
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"), nil)
	a.want("WASM", "return (await WebAssembly.instantiate(new Uint8Array([0,97,115,109,1,0,0,0]))).instance instanceof WebAssembly.Instance", "true")
	media := func(url string) string {
		return "violations.length = 0; for (const n of ['audio', 'video']) { const m = document.createElement(n); m.src = '" + url + "'; document.body.append(m); m.load() } await new Promise(r => setTimeout(r, 500)); return violations.map(v => v.split(' ')[0]).join()"
	}
	a.want("media from https", media("https://storage.invalid/a.mp4?signature=x"), "")
	a.want("media from http", media("http://storage.invalid/a.mp4"), "media-src,media-src")
	a.want("secure context", "return isSecureContext && !!crypto.subtle", "true")

	a.want("clock format", "return host.hourCycle", "h23")
	switch runtime.GOOS {
	case "darwin":
		// The system starts WebKit's processes, without our TZ: they have its own zone.
		file, err := os.Readlink("/etc/localtime")
		if err != nil {
			t.Fatal(err)
		}
		at, err := time.LoadLocation(file[strings.Index(file, "zoneinfo/")+len("zoneinfo/"):])
		if err != nil {
			t.Fatal(err)
		}
		_, east := time.Now().In(at).Zone()
		if got := a.main("return new Date().getTimezoneOffset()"); got != fmt.Sprint(-east/60) && got != "-540" {
			t.Errorf("time zone: %s, want that of %s (%d) or of TZ (-540)", got, at, -east/60)
		}
	case "linux":
		a.want("time zone", "return Intl.DateTimeFormat().resolvedOptions().timeZone+new Date(0).getTimezoneOffset()", zone+"-540")
	}
	got := a.main("const p = new Promise(yes => addEventListener('workfort:hour-cycle', e => yes(e.detail.hourCycle), {once: true})); window.clock = p; return 'listening'")
	a.window.Send("workfort:hour-cycle", map[string]any{"hourCycle": "h12", "is24Hour": false})
	if got += a.main("return soon(window.clock)"); got != "listeningh12" {
		t.Errorf("a change of the clock format: %q", got)
	}
}

// Sign-in goes through the system's browser and returns to 127.0.0.1.
func TestSignInThroughTheBrowser(t *testing.T) {
	l := keepLog(t)
	f := testfort.New(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	redirect := "http://" + ln.Addr().String() + "/auth/callback"
	ln.Close()

	a := launch(t, filepath.Join(t.TempDir(), "scope.db"), browser(t))
	start := "window.done = new Promise(yes => addEventListener('workfort:signed-in', e => yes(e.detail.error ?? 'signed in'), {once: true}));" +
		"const login = await (await call('start_fort_login', {fort: 'home', fortUrl: " + quote(f.URL) + ", redirectUri: " + quote(redirect) + "})).json();"

	// Somebody else's answer doesn't end it.
	a.want("a wrong state", start+"return login.status", "ready")
	resp, err := http.Get(redirect + "?code=x&state=wrong")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 400 {
		t.Errorf("a wrong state: %d", resp.StatusCode)
	}
	a.want("signed out", "return (await (await call('check_oidc_session', {fort: 'home'})).json()).authenticated", "false")

	a.want("sign-in", start+"const r = await call('open_external_url', {url: login.auth_url}); return r.ok ? soon(window.done, 15000) : r.text()", "signed in")
	a.want("signed in", "return (await (await call('check_oidc_session', {fort: 'home'})).json()).authenticated", "true")
	a.want("no token for the page", "return /token|verifier|secret/i.test(JSON.stringify(await (await call('get_oidc_session', {fort: 'home'})).json()).replace('has_session', ''))", "false")
	if s := l.String(); strings.Contains(s, "code=") || strings.Contains(s, "state=") {
		t.Error("the sign-in is in the log")
	}
}

// follow does what a browser does at the provider of a test fort.
func follow(address string) error {
	resp, err := http.Get(address)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return errors.New(resp.Status)
	}
	return nil
}

// A window fits what its page asks for, in the page's own pixels.
func TestResizeGivesThePageItsRoom(t *testing.T) {
	r := openApproval(t)
	for _, want := range []string{"560x377", "560x260"} {
		var width, height int
		fmt.Sscanf(want, "%dx%d", &width, &height)
		r.window.Resize(width, height)
		var got string
		for end := time.Now().Add(10 * time.Second); got != want && time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
			got = r.ask(t, r.window, "return innerWidth + 'x' + innerHeight")
		}
		if got != want {
			t.Errorf("the page has %s, want %s", got, want)
		}
	}
}
