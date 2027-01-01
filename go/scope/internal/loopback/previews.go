// SPDX-License-Identifier: Apache-2.0

package loopback

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/url"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	// PreviewCookieName is the cookie of the WebView that opened a preview.
	PreviewCookieName = "workfort_preview"

	// previewLaunch is reserved on the previews' origin, as on those of Pylon.
	previewLaunch = "/.well-known/workfort/preview-launch/"
	previewOpened = previewLaunch + "opened"
	previewSocket = previewLaunch + "socket"

	// PreviewProtocol is a WebSocket's subprotocol when the preview asks for none itself,
	// and before a ticket: a page can't set headers on a WebSocket.
	PreviewProtocol = "workfort-preview"
	socketLife      = 15 * time.Second
	maxSockets      = 64 // tickets at once
)

// Previews serves the page's Live Design previews on an origin of their own, beside the
// page's. What runs there is a stranger's code: it has no way to the page, its commands
// or its secrets, and gets no credentials of the fort.
//
// The address alone opens nothing, as every program of this machine could use it. The
// launch address works once, in a frame, and after that every request and WebSocket needs
// what only this WebView has and no script can read:
//   - in Chromium's, a cookie that the launch address gives out;
//   - in WebKit's, which over http takes no cookie of a frame from another site, a key that
//     native code answers with when this server asks for a sign-in (HTTP Basic). WebKit
//     sends none with a WebSocket, so PreviewScript first fetches a ticket for each one,
//     which works once and for seconds.
//
// There is one preview at a time: the page's policy names exactly this origin, and two at
// once would share it.
type Previews struct {
	host, origin string
	key          string // "": the cookie
	srv          *http.Server

	mu      sync.Mutex
	parent  string // the page's origin; only it may frame a preview
	closed  bool
	current *previewing
}

type previewing struct {
	id             string
	ticket, cookie string               // ticket is "" once used
	sockets        map[string]time.Time // unused tickets for WebSockets
	next           http.Handler
	ctx            context.Context
	end            context.CancelFunc
}

// previewHost is a random name for this launch. Cookies ignore ports, so on macOS, where
// the page is at 127.0.0.1, it must be another host: see hostName.
func previewHost(system string) string {
	if system == "darwin" {
		return "localhost"
	}
	name := make([]byte, 16)
	rand.Read(name)
	return "pv-" + hex.EncodeToString(name) + ".localhost"
}

// StartPreviews listens on a port the system picks. Until StartPage nothing can be framed.
func StartPreviews() (*Previews, error) {
	listeners, port, err := listenBoth()
	if err != nil {
		return nil, err
	}
	p := &Previews{host: previewHost(runtime.GOOS) + ":" + port, parent: "'none'"}
	p.origin = "http://" + p.host
	if usesKey(runtime.GOOS) {
		p.key = random()
	}
	p.srv = &http.Server{Handler: p, ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 64 << 10}
	for _, ln := range listeners {
		go p.srv.Serve(ln)
	}
	return p, nil
}

// listenBoth takes the same port on 127.0.0.1 and ::1. A browser may look for localhost
// at either, and must not find another program there.
func listenBoth() ([]net.Listener, string, error) {
	for range 20 {
		four, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			return nil, "", err
		}
		_, port, _ := net.SplitHostPort(four.Addr().String())
		six, err := net.Listen("tcp6", "[::1]:"+port)
		if err == nil {
			return []net.Listener{four, six}, port, nil
		}
		if probe, perr := net.Listen("tcp6", "[::1]:0"); perr != nil {
			return []net.Listener{four}, port, nil // no IPv6 here
		} else {
			probe.Close()
		}
		four.Close()
	}
	return nil, "", errors.New("no free port for previews")
}

// StartPage is Start for a page that may frame previews.
func (p *Previews) StartPage(next http.Handler, invoke Invoke, allow ...string) (*Server, error) {
	s, err := listen(framing(p.origin), false, next, invoke, allow)
	if err != nil {
		return nil, err
	}
	s.previews = p
	p.mu.Lock()
	p.parent = s.origin
	p.mu.Unlock()
	return s, nil
}

// framing is csp with one more origin that the page may frame.
func framing(origin string) string {
	return strings.Replace(csp, "frame-src 'self';", "frame-src 'self' "+origin+";", 1)
}

// Origin is where the previews are.
func (p *Previews) Origin() string { return p.origin }

// Open begins the preview id, which next serves until then, and ends the one before. The
// launch address works once: never log it.
func (p *Previews) Open(id string, until time.Time, next http.Handler) (launch string, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return "", net.ErrClosed
	}
	p.endLocked()
	v := &previewing{id: id, ticket: random(), cookie: random(), sockets: map[string]time.Time{}, next: next}
	v.ctx, v.end = context.WithDeadline(context.Background(), until)
	p.current = v
	return p.origin + previewLaunch + "?ticket=" + v.ticket, nil
}

// End ends the preview id, or with "" any, with its requests and WebSockets.
func (p *Previews) End(id string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.current != nil && (id == "" || p.current.id == id) {
		p.endLocked()
	}
}

func (p *Previews) endLocked() {
	if p.current != nil {
		p.current.end()
		p.current = nil
	}
}

func (p *Previews) Close() error {
	p.mu.Lock()
	p.closed = true
	p.endLocked()
	p.mu.Unlock()
	return p.srv.Close()
}

// redeem swaps a ticket for the preview it opens.
func (p *Previews) redeem(ticket string) *previewing {
	p.mu.Lock()
	defer p.mu.Unlock()
	if v := p.current; v != nil && v.ctx.Err() == nil && same(ticket, v.ticket) {
		v.ticket = ""
		return v
	}
	return nil
}

func usesKey(system string) bool { return system == "linux" || system == "darwin" }

// opened is the preview that r's WebView has opened.
func (p *Previews) opened(r *http.Request) *previewing {
	c := r.CookiesNamed(PreviewCookieName)
	_, key, _ := r.BasicAuth()
	p.mu.Lock()
	defer p.mu.Unlock()
	if v := p.current; v != nil && v.ctx.Err() == nil && v.ticket == "" &&
		(p.key != "" && same(key, p.key) || p.key == "" && len(c) == 1 && same(c[0].Value, v.cookie)) {
		return v
	}
	return nil
}

// PreviewScript is what native code runs at the start of every page of the previews at
// origin, on the systems where these have a key. It is part of the preview, which may read
// or replace it: it only holds what the preview can ask for anyway. Except for the camera,
// which it takes away for good, also from the preview's own empty frames: WebKit ignores
// Permissions-Policy, and WebKitGTK doesn't tell native code which frame asks.
func PreviewScript(origin string) string {
	at, _ := json.Marshal(origin)
	return `(()=>{if(window===window.top||window.origin!==` + string(at) + `)return;` +
		`if(window.MediaDevices)Object.defineProperty(MediaDevices.prototype,'getUserMedia',{value:async()=>{throw new DOMException('Not for previews','NotAllowedError')}});` +
		`if(location.origin!==window.origin)return;const Real=WebSocket;` +
		`window.WebSocket=new Proxy(Real,{construct(target,args,as){let [url,protocols]=args;try{` +
		`const u=new URL(url,location.href);if(u.host===location.host){const x=new XMLHttpRequest();x.open('POST','` + previewSocket + `',false);x.send();` +
		`if(x.status===200)protocols=[...[].concat(protocols??[]),'` + PreviewProtocol + `','` + PreviewProtocol + `.'+x.responseText]}}catch{}` +
		`return Reflect.construct(target,protocols===undefined?[url]:[url,protocols],as)}})})();`
}

// socket gives out a ticket for one WebSocket of v.
func (p *Previews) socket(v *previewing) (string, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := time.Now()
	maps.DeleteFunc(v.sockets, func(_ string, until time.Time) bool { return now.After(until) })
	if len(v.sockets) >= maxSockets {
		return "", false
	}
	ticket := random()
	v.sockets[ticket] = now.Add(socketLife)
	return ticket, true
}

// upgraded is the preview that r's WebSocket has a ticket for. It takes the ticket out of
// the subprotocols, and leaves the preview's own ones.
func (p *Previews) upgraded(h http.Header) (v *previewing, own bool) {
	var ticket string
	var theirs []string
	for _, s := range strings.Split(strings.Join(h.Values("Sec-WebSocket-Protocol"), ","), ",") {
		s = strings.TrimSpace(s)
		if t, is := strings.CutPrefix(s, PreviewProtocol+"."); is {
			ticket = t
		} else if s != "" && s != PreviewProtocol {
			theirs = append(theirs, s)
		}
	}
	h.Del("Sec-WebSocket-Protocol")
	if len(theirs) > 0 {
		h.Set("Sec-WebSocket-Protocol", strings.Join(theirs, ", "))
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.current == nil || p.current.ctx.Err() != nil {
		return nil, false
	}
	until, ok := p.current.sockets[ticket] // random: nothing to learn from its timing
	delete(p.current.sockets, ticket)
	if !ok || time.Now().After(until) {
		return nil, false
	}
	return p.current, len(theirs) > 0
}

// showing: a preview is open, for whoever has the key.
func (p *Previews) showing() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.current != nil && p.current.ctx.Err() == nil && p.current.ticket == ""
}

// previewCookie: the page and its preview are different sites, so the cookie must say
// that it may go into a frame. Chromium takes that only with Secure, which it allows for
// localhost, and keeps it even when it refuses other sites' cookies if it is partitioned.
func previewCookie(value string) *http.Cookie {
	return &http.Cookie{Name: PreviewCookieName, Value: value, Path: "/", HttpOnly: true, SameSite: http.SameSiteNoneMode, Secure: true, Partitioned: true}
}

// policy is that of all that a preview shows, as at Pylon's own preview origins, and a
// sandbox in which it can't take the window away from the page. Development servers need
// inline scripts, eval and a WebSocket.
func (p *Previews) policy(parent string) string {
	return "default-src 'self' blob: data:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; " +
		"connect-src 'self' ws://" + p.host + "; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; form-action 'self'; " +
		"frame-ancestors " + parent + "; sandbox allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-pointer-lock"
}

// check returns 0, or the status and the reason of a refusal, for all but the cookie.
func (p *Previews) check(r *http.Request) (int, string) {
	h := r.Header
	if r.Host != p.host {
		return http.StatusMisdirectedRequest, "host"
	}
	dest, site := h.Get("Sec-Fetch-Dest"), h.Get("Sec-Fetch-Site")
	if dest == "serviceworker" || len(h.Values("Service-Worker")) > 0 {
		return http.StatusForbidden, "service worker" // it would outlive the preview
	}
	read := r.Method == http.MethodGet || r.Method == http.MethodHead
	if dest == "iframe" && read {
		return 0, "" // the page opens it; frame-ancestors keeps others out
	}
	if o := h.Values("Origin"); len(o) > 0 && (len(o) != 1 || o[0] != p.origin) {
		return http.StatusForbidden, "origin"
	}
	if strings.EqualFold(h.Get("Upgrade"), "websocket") {
		// Browsers always send Origin here, and not all send Sec-Fetch-Site.
		if h.Get("Origin") == "" || site != "" && site != "same-origin" {
			return http.StatusForbidden, "websocket origin"
		}
		return 0, ""
	}
	// WebKit doesn't say it for the request that waits for its answer in PreviewScript.
	// Another page's would have its own Origin.
	waits := site == "" && r.Method == http.MethodPost && r.URL.Path == previewSocket && h.Get("Origin") != ""
	if site != "same-origin" && !waits {
		return http.StatusForbidden, "site"
	}
	return 0, ""
}

func (p *Previews) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p.mu.Lock()
	parent := p.parent
	p.mu.Unlock()
	out := w.Header()
	out.Set("Content-Security-Policy", p.policy(parent))
	out.Set("Cache-Control", "no-store") // the next preview has the same addresses
	out.Set("Referrer-Policy", "no-referrer")
	out.Set("X-Content-Type-Options", "nosniff")
	out.Set("Permissions-Policy", noDevices) // previewAnswer keeps it, whatever the preview says
	out.Set("Cross-Origin-Resource-Policy", "same-origin")

	if r.Host == p.host && r.Header.Get("Sec-Fetch-Dest") == "document" {
		w.WriteHeader(http.StatusNoContent) // the window stays on the page that it shows
		return
	}
	if status, why := p.check(r); status != 0 {
		slog.Warn("preview: refused", "why", why) // no URL: it could hold a secret
		http.Error(w, "refused", status)
		return
	}
	frame := r.Header.Get("Sec-Fetch-Dest") == "iframe"
	if r.URL.Path == previewLaunch {
		var v *previewing
		if frame && r.Method == http.MethodGet {
			v = p.redeem(r.URL.Query().Get("ticket"))
		}
		if v == nil {
			p.failed(w, parent, frame, http.StatusForbidden, "ticket_invalid")
			return
		}
		out.Set("Clear-Site-Data", `"storage"`) // what an earlier preview left
		if p.key == "" {
			http.SetCookie(w, previewCookie(v.cookie))
		}
		http.Redirect(w, r, previewOpened, http.StatusSeeOther)
		return
	}
	upgrade := strings.EqualFold(r.Header.Get("Upgrade"), "websocket")
	var v *previewing
	if upgrade && p.key != "" {
		var own bool
		if v, own = p.upgraded(r.Header); v != nil && !own {
			out.Set("Sec-WebSocket-Protocol", PreviewProtocol)
		}
	} else {
		v = p.opened(r)
	}
	if v == nil && !upgrade && p.key != "" && p.showing() {
		out.Set("WWW-Authenticate", `Basic realm="preview"`)
	}
	switch {
	case v == nil && r.URL.Path == previewOpened:
		p.failed(w, parent, frame, http.StatusUnauthorized, "cookie_dropped")
		return
	case v == nil:
		p.failed(w, parent, frame, http.StatusUnauthorized, "session_expired")
		return
	case r.URL.Path == previewOpened:
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return
	case r.URL.Path == previewSocket && r.Method == http.MethodPost && p.key != "":
		ticket, ok := p.socket(v)
		if !ok {
			http.Error(w, "too many", http.StatusTooManyRequests)
			return
		}
		io.WriteString(w, ticket)
		return
	case strings.HasPrefix(r.URL.Path, previewLaunch):
		http.NotFound(w, r)
		return
	}
	for _, name := range []string{"Cookie", "Authorization"} {
		r.Header.Del(name)
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	defer context.AfterFunc(v.ctx, cancel)()
	v.next.ServeHTTP(&previewAnswer{ResponseWriter: w, p: p, v: v, policy: out.Clone()}, r.WithContext(ctx))
}

// failed tells the page why its frame shows nothing, with the message that Pylon's launch
// page sends.
func (p *Previews) failed(w http.ResponseWriter, parent string, frame bool, status int, code string) {
	if w.Header().Get("WWW-Authenticate") == "" { // else it asks, as it does first of every WebView
		slog.Warn("preview: refused", "why", code)
	}
	if !frame {
		http.Error(w, "refused", status)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(status)
	io.WriteString(w, `<!doctype html><script>parent.postMessage({type:"workfort.preview.failed",code:"`+code+`"},"`+parent+`")</script>`)
}

// previewAnswer keeps a preview's answers from acting on the origin that serves them.
type previewAnswer struct {
	http.ResponseWriter
	p      *Previews
	v      *previewing
	policy http.Header
	done   bool
}

// Unwrap is for Flush and the deadlines.
func (a *previewAnswer) Unwrap() http.ResponseWriter { return a.ResponseWriter }

func (a *previewAnswer) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	c, rw, err := http.NewResponseController(a.ResponseWriter).Hijack()
	if err != nil {
		return nil, nil, err
	}
	// Whatever next does, the WebSocket ends with the preview.
	return previewConn{c, context.AfterFunc(a.v.ctx, func() { c.Close() })}, rw, nil
}

type previewConn struct {
	net.Conn
	forget func() bool
}

func (c previewConn) Close() error { c.forget(); return c.Conn.Close() }

// notTheirs are answers' headers about the origin or its storage. Its policies are ours.
var notTheirs = []string{"Set-Cookie", "Set-Cookie2", "Clear-Site-Data", "Strict-Transport-Security", "Service-Worker-Allowed", "X-Frame-Options",
	"Alt-Svc", "Nel", "Report-To", "Reporting-Endpoints", "Refresh"}

func (a *previewAnswer) WriteHeader(status int) {
	if a.done {
		return
	}
	a.done = status >= 200 || status == http.StatusSwitchingProtocols
	h := a.Header()
	for name := range h {
		if strings.HasPrefix(name, "Access-Control-") || strings.HasPrefix(name, "Content-Security-Policy") || slices.Contains(notTheirs, name) {
			h.Del(name)
		}
	}
	for name, v := range a.policy {
		h[name] = v
	}
	if to := h.Get("Location"); to != "" {
		base, _ := url.Parse(a.p.origin)
		if u, err := base.Parse(to); err != nil || u.Scheme != base.Scheme || u.Host != base.Host {
			h.Del("Location")
			status = http.StatusBadGateway
		}
	}
	a.ResponseWriter.WriteHeader(status)
}

func (a *previewAnswer) Write(b []byte) (int, error) {
	if !a.done {
		a.WriteHeader(http.StatusOK)
	}
	return a.ResponseWriter.Write(b)
}
