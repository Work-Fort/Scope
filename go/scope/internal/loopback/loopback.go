// SPDX-License-Identifier: Apache-2.0

// Package loopback serves the unchanged shell and the fort API to one WebView
// over real HTTP and WebSockets on 127.0.0.1, and to nobody else. An address on
// the loopback interface proves nothing: every program on the machine can connect,
// and every page in the WebView can try.
//
// A request needs all of:
//   - the exact Host, a random name under .localhost for this launch. Cookies
//     ignore ports, so on 127.0.0.1 another local server could be sent ours
//     (macOS has to use 127.0.0.1: see hostName);
//   - no Origin, or exactly ours, and a Sec-Fetch-Site the browser sets itself;
//   - the session cookie (HttpOnly, SameSite=Strict), given out only for a
//     single-use bootstrap value that native code sends as a header;
//   - for everything but the browser's own loads of scripts, styles and media:
//     the page token, which native code puts in the main page only.
package loopback

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"path"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

const (
	BootHeader  = "X-Workfort-Boot"
	TokenHeader = "X-Workfort-Loopback"
	CookieName  = "workfort_loopback"
	// Protocol is the WebSocket subprotocol we answer with; the token follows
	// TokenProtocol, because a page can't set headers on a WebSocket.
	Protocol      = "workfort-loopback"
	TokenProtocol = "workfort-token."

	invokePath = "/_host/invoke"
	// maxInvoke takes the largest command: a service's 8 notification sounds of
	// 256 KiB, in base64.
	maxInvoke = 4 << 20
)

// csp lets nobody frame the page and keeps it from other http servers, such as
// those of this machine. It is no border between scripts: it allows inline ones,
// eval and requests to any https address, which service UIs need, so all that runs
// in the page has all of the page's commands. An approval needs a page and a server
// of its own, with a narrow policy. Files and media load straight from the storage
// that a signed link names, never through Scope. The page may frame its own origin,
// where only a service's sandboxed signed media answers a frame: see check and answer.
// A page with previews may frame their origin too, and no other: see Previews.
const csp = "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; " +
	"style-src 'self' 'unsafe-inline'; img-src 'self' https: data: blob:; media-src 'self' https: blob:; " +
	"font-src 'self' data:; connect-src 'self' https:; frame-src 'self'; frame-ancestors 'none'; " +
	"object-src 'none'; base-uri 'none'; form-action 'self'"

// approvalCSP is for a page that approves: only our own files run and answer in it.
// The worker colours scripts and commands. Inline styles are the components' own.
const approvalCSP = "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
	"font-src 'self' data:; connect-src 'self'; frame-src 'none'; frame-ancestors 'none'; object-src 'none'; " +
	"base-uri 'none'; form-action 'none'"

// framedCSP and documentCSP come on top of a service's own policy for signed media, so
// both hold: whatever the service allows, its file never gets the page's origin, and
// runs scripts in a frame only.
const (
	framedCSP   = "sandbox allow-scripts; frame-ancestors 'self'"
	documentCSP = "sandbox; frame-ancestors 'none'"
)

// What a page may ask the engine for, where the engine knows this header (Chromium). The
// shell may ask for the camera and can't pass that on to a frame of another origin. Native
// code decides too: see webview.Options.Camera.
const (
	shellDevices = "camera=(self), microphone=(), geolocation=(), display-capture=()"
	noDevices    = "camera=(), microphone=(), geolocation=()"
)

// policy is csp, and on Windows no new windows: WebView2 asks its host about one only
// after the engine has made it, when the request may be on its way. Links don't need
// them: the shell sends those to open_external_url. Not elsewhere, as an engine may
// refuse a page with both a sandbox and a Cross-Origin-Opener-Policy; Chromium doesn't.
func policy(system, csp string) string {
	if system == "windows" {
		return csp + "; sandbox allow-scripts allow-same-origin allow-forms allow-modals allow-downloads allow-pointer-lock"
	}
	return csp
}

// Invoke answers one command of the page.
type Invoke func(ctx context.Context, command string, args json.RawMessage) (any, error)

type Server struct {
	host, origin, cookie, token string
	csp                         string
	workers                     bool // the page may start workers, from /assets/ only
	services                    bool // next passes requests on to a fort's services

	next   http.Handler
	invoke Invoke
	allow  []string
	srv    *http.Server

	mu     sync.Mutex
	boot   string
	closed bool
	live   map[net.Conn]bool // WebSockets, which http.Server no longer knows

	previews *Previews // of the page, or nil
}

// Bootstrap is what native code needs to open the page. Only the native call that
// returns it carries it: never a URL, a log or a file. Printing one hides it.
type Bootstrap struct {
	Origin string `json:"origin"`
	Boot   string `json:"boot"`
	Token  string `json:"token"`
	// Capabilities are the commands that the page may use.
	Capabilities []string `json:"capabilities"`
	// PreviewOrigin is the one other origin that a frame of the page may show, or "".
	PreviewOrigin string `json:"preview_origin,omitempty"`
	// PreviewKey is what the WebView answers that origin's request to sign in with, on the
	// systems where it can't have a cookie there: see Previews. "" elsewhere.
	PreviewKey string `json:"-"`
}

func (b Bootstrap) String() string   { return "loopback.Bootstrap{" + b.Origin + " …}" }
func (b Bootstrap) GoString() string { return b.String() }

func random() string {
	b := make([]byte, 32)
	rand.Read(b) // never fails (crypto/rand)
	return base64.RawURLEncoding.EncodeToString(b)
}

// hostName is a random name for this launch. WebKit on macOS 15 can't look up names
// under .localhost (docs/research/arcade-localhost), so there it is the address.
// The cookie then fits every port of 127.0.0.1, but this WebView goes to no other
// one: the policy above and internal/webview refuse all http but our own origin,
// and its cookies are in memory only, apart from any browser's.
func hostName(system string) string {
	if system == "darwin" {
		return "127.0.0.1"
	}
	name := make([]byte, 16)
	rand.Read(name)
	return "wf-" + hex.EncodeToString(name) + ".localhost"
}

// Start listens on a port the system picks. The page may use only the commands
// in allow.
func Start(next http.Handler, invoke Invoke, allow ...string) (*Server, error) {
	return listen(csp, false, next, invoke, allow)
}

// StartApproval is Start for a page that may approve something. It has a server of
// its own, so no page of another one has its cookie, its token or its commands, and
// a policy under which nothing but next's own files runs. next must serve trusted
// files only, never a fort's.
func StartApproval(next http.Handler, invoke Invoke, allow ...string) (*Server, error) {
	return listen(approvalCSP, true, next, invoke, allow)
}

func listen(csp string, workers bool, next http.Handler, invoke Invoke, allow []string) (*Server, error) {
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	_, port, _ := net.SplitHostPort(ln.Addr().String())
	host := hostName(runtime.GOOS) + ":" + port
	s := &Server{
		host: host, origin: "http://" + host, cookie: random(), token: random(),
		csp: csp, workers: workers, services: !workers, next: next, invoke: invoke, allow: allow, live: map[net.Conn]bool{},
	}
	s.srv = &http.Server{Handler: s, ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 64 << 10}
	go s.srv.Serve(ln)
	return s, nil
}

// Close ends the server and every open WebSocket. Its secrets end with it.
func (s *Server) Close() error {
	s.mu.Lock()
	s.boot, s.closed = "", true
	for c := range s.live {
		c.Close()
	}
	s.mu.Unlock()
	if s.previews != nil {
		s.previews.Close()
	}
	return s.srv.Close()
}

// liveConn is a WebSocket's connection, which Close must end.
type liveConn struct {
	net.Conn
	s *Server
}

func (c liveConn) Close() error {
	c.s.mu.Lock()
	delete(c.s.live, c.Conn)
	c.s.mu.Unlock()
	return c.Conn.Close()
}

// Bootstrap makes a new single-use value; an unused older one stops working. The preview
// of the page before ends.
func (s *Server) Bootstrap() Bootstrap {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.boot = random()
	b := Bootstrap{Origin: s.origin, Boot: s.boot, Token: s.token, Capabilities: slices.Clone(s.allow)}
	if s.previews != nil {
		s.previews.End("")
		b.PreviewOrigin, b.PreviewKey = s.previews.origin, s.previews.key
	}
	return b
}

func (s *Server) useBoot(got string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !same(got, s.boot) {
		return false
	}
	s.boot = ""
	return true
}

func same(got, want string) bool {
	return want != "" && subtle.ConstantTimeCompare([]byte(got), []byte(want)) == 1
}

// What a page's own markup loads. It can't carry the token.
var markup = []string{"script", "style", "image", "font", "audio", "video", "track", "manifest"}

func (s *Server) hasCookie(r *http.Request) bool {
	c := r.CookiesNamed(CookieName)
	return len(c) == 1 && same(c[0].Value, s.cookie)
}

// check returns 0, or the status and the reason of a refusal.
func (s *Server) check(r *http.Request) (int, string) {
	h := r.Header
	if r.Host != s.host {
		return http.StatusMisdirectedRequest, "host"
	}
	if o := h.Values("Origin"); len(o) > 0 && (len(o) != 1 || o[0] != s.origin) {
		return http.StatusForbidden, "origin"
	}
	site, dest := h.Get("Sec-Fetch-Site"), h.Get("Sec-Fetch-Dest")
	read := r.Method == http.MethodGet || r.Method == http.MethodHead

	// WebKit repeats the first request, header and all, when it loads the page again.
	// Then the cookie counts, as it does without the header.
	if boot := h.Get(BootHeader); boot != "" && !s.hasCookie(r) {
		if r.Method != http.MethodGet || r.URL.RequestURI() != "/" || site != "none" || dest != "document" || !s.useBoot(boot) {
			return http.StatusUnauthorized, "bootstrap"
		}
		return 0, ""
	}
	if !s.hasCookie(r) {
		return http.StatusUnauthorized, "cookie"
	}
	if strings.EqualFold(h.Get("Upgrade"), "websocket") {
		// Browsers always send Origin here, and not all send Sec-Fetch-Site.
		if h.Get("Origin") == "" || (site != "" && site != "same-origin") {
			return http.StatusForbidden, "websocket origin"
		}
		if !s.takeProtocol(h) {
			return http.StatusUnauthorized, "websocket token"
		}
		return 0, ""
	}
	if dest == "document" {
		// Reloads and navigations inside the shell.
		if !read || (site != "same-origin" && site != "none") {
			return http.StatusForbidden, "navigation"
		}
		return 0, ""
	}
	if site != "same-origin" {
		return http.StatusForbidden, "site"
	}
	if read && slices.Contains(markup, dest) {
		return 0, ""
	}
	if read && s.workers && dest == "worker" && strings.HasPrefix(r.URL.Path, "/assets/") && r.URL.Path == path.Clean(r.URL.Path) {
		return 0, "" // no other page's: the main one runs what a fort's services sent
	}
	if read && dest == "iframe" && s.signedMedia(r) {
		return 0, "" // answer sees to its sandbox
	}
	if dest != "empty" {
		return http.StatusForbidden, "destination" // other frames, objects, other workers
	}
	if !same(h.Get(TokenHeader), s.token) {
		return http.StatusUnauthorized, "token"
	}
	return 0, ""
}

// signedMedia: r goes to a service without any credentials, for a file that its own
// signature opens.
func (s *Server) signedMedia(r *http.Request) bool {
	return s.services && (r.Method == http.MethodGet || r.Method == http.MethodHead) &&
		domain.IsSignedMediaRoute(r.URL.EscapedPath(), r.URL.RawQuery)
}

// sandboxed reads the enforced policies of an answer as a browser does (CSP3 §2.2.2):
// at least one has a sandbox, and none of those keeps the origin.
func sandboxed(policies []string) (ok bool) {
	for _, p := range strings.Split(strings.Join(policies, ","), ",") {
		for _, directive := range strings.Split(p, ";") {
			words := strings.FieldsFunc(directive, func(r rune) bool { return strings.ContainsRune("\t\n\f\r ", r) })
			if len(words) == 0 || !strings.EqualFold(words[0], "sandbox") {
				continue
			}
			if slices.ContainsFunc(words[1:], func(w string) bool { return strings.EqualFold(w, "allow-same-origin") }) {
				return false
			}
			ok = true
			break // a policy's first one counts
		}
	}
	return ok
}

// takeProtocol checks the token among the WebSocket subprotocols and leaves the
// page's own ones.
func (s *Server) takeProtocol(h http.Header) (ok bool) {
	var own []string
	for _, p := range strings.Split(strings.Join(h.Values("Sec-WebSocket-Protocol"), ","), ",") {
		p = strings.TrimSpace(p)
		if token, is := strings.CutPrefix(p, TokenProtocol); is {
			ok = ok || same(token, s.token)
		} else if p != "" && p != Protocol {
			own = append(own, p)
		}
	}
	h.Del("Sec-WebSocket-Protocol")
	if len(own) > 0 {
		h.Set("Sec-WebSocket-Protocol", strings.Join(own, ", "))
	}
	return ok
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	out := w.Header()
	out.Set("Content-Security-Policy", policy(runtime.GOOS, s.csp))
	out.Set("X-Frame-Options", "DENY")
	out.Set("X-Content-Type-Options", "nosniff")
	out.Set("Referrer-Policy", "same-origin")
	out.Set("Cross-Origin-Resource-Policy", "same-origin")
	out.Set("Cross-Origin-Opener-Policy", "same-origin")
	out.Set("Permissions-Policy", noDevices)
	if s.services {
		out.Set("Permissions-Policy", shellDevices)
	}

	if status, why := s.check(r); status != 0 {
		slog.Warn("loopback: refused", "why", why) // no URL: it could hold a secret
		http.Error(w, "refused", status)
		return
	}
	if r.Header.Get(BootHeader) != "" && !s.hasCookie(r) {
		out.Set("Cache-Control", "no-store")
		http.SetCookie(w, &http.Cookie{Name: CookieName, Value: s.cookie, Path: "/", HttpOnly: true, SameSite: http.SameSiteStrictMode})
	}
	// A link of the page to a file may lead to the storage itself. Requests with
	// the token may not: fetch() would send the token along.
	media := r.Header.Get(TokenHeader) == "" && slices.Contains([]string{"image", "audio", "video"}, r.Header.Get("Sec-Fetch-Dest"))
	signed, dest := s.signedMedia(r), r.Header.Get("Sec-Fetch-Dest")
	if signed && (dest == "iframe" || dest == "document") {
		// A 304 would have no policy to check.
		r.Header.Del("If-None-Match")
		r.Header.Del("If-Modified-Since")
	}
	// Ours stay here: no service of a fort gets to see them.
	r.Header.Del(BootHeader)
	r.Header.Del(TokenHeader)
	r.Header.Del("Cookie")
	if r.URL.Path == invokePath {
		s.serveInvoke(w, r)
		return
	}
	if strings.HasPrefix(r.URL.Path, "/wails/") {
		http.NotFound(w, r) // not the shell's index.html, which would look like an answer
		return
	}
	if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") && r.Header.Get("Sec-WebSocket-Protocol") == "" {
		out.Set("Sec-WebSocket-Protocol", Protocol)
	}
	s.next.ServeHTTP(&answer{ResponseWriter: w, s: s, media: media, signed: signed, dest: dest, policy: out.Clone()}, r)
}

func (s *Server) serveInvoke(w http.ResponseWriter, r *http.Request) {
	var call struct {
		Command string          `json:"command"`
		Args    json.RawMessage `json:"args"`
	}
	if r.Method != http.MethodPost || json.NewDecoder(http.MaxBytesReader(w, r.Body, maxInvoke)).Decode(&call) != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	if !slices.Contains(s.allow, call.Command) {
		w.WriteHeader(http.StatusForbidden)
		json.NewEncoder(w).Encode(map[string]string{"error": "not available to the page"})
		return
	}
	out, err := s.invoke(r.Context(), call.Command, call.Args)
	if err != nil {
		w.WriteHeader(http.StatusUnprocessableEntity)
		json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
		return
	}
	json.NewEncoder(w).Encode(out)
}

// answer holds a fort's response to our rules: it can't open the server to
// other origins, loosen the page's policy, or send the page's token elsewhere.
type answer struct {
	http.ResponseWriter
	s      *Server
	media  bool // a redirect to https is fine
	signed bool // see signedMedia
	dest   string
	policy http.Header
	done   bool
	// refused: we have answered instead, and drop the fort's body.
	refused bool
}

func (a *answer) Unwrap() http.ResponseWriter { return a.ResponseWriter }

// Hijack is what a WebSocket upgrade asks for.
func (a *answer) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	c, rw, err := http.NewResponseController(a.ResponseWriter).Hijack()
	if err != nil {
		return nil, nil, err
	}
	a.done = true
	a.s.mu.Lock()
	defer a.s.mu.Unlock()
	if a.s.closed {
		c.Close()
		return nil, nil, net.ErrClosed
	}
	a.s.live[c] = true
	return liveConn{c, a.s}, rw, nil
}

func (a *answer) WriteHeader(status int) {
	if a.done {
		return
	}
	a.done = status >= 200 || status == http.StatusSwitchingProtocols
	h := a.Header()
	for name := range h {
		if strings.HasPrefix(name, "Access-Control-") {
			h.Del(name)
		}
	}
	own := h.Values("Content-Security-Policy")
	if ours := a.policy["Content-Security-Policy"]; len(own) >= len(ours) && slices.Equal(own[:len(ours)], ours) {
		own = own[len(ours):] // the service added its own to ours, or has none
	}
	for _, name := range []string{"Content-Security-Policy", "X-Frame-Options", "X-Content-Type-Options", "Referrer-Policy", "Cross-Origin-Resource-Policy", "Cross-Origin-Opener-Policy", "Permissions-Policy"} {
		h[name] = a.policy[name]
	}
	if a.signed {
		h.Add("Vary", "Sec-Fetch-Dest") // the policy differs
		h.Set("Permissions-Policy", noDevices)
		switch {
		case a.dest == "iframe" && !sandboxed(own):
			if a.done {
				a.refuse(status)
			}
			return
		case a.dest == "iframe":
			h["Content-Security-Policy"] = append(slices.Clone(own), framedCSP)
			h.Set("X-Frame-Options", "SAMEORIGIN")
			h.Set("Referrer-Policy", "no-referrer")
		case a.dest == "document":
			if !sandboxed(own) {
				own = a.policy["Content-Security-Policy"]
			}
			h["Content-Security-Policy"] = append(slices.Clone(own), documentCSP)
			h.Del("Cross-Origin-Opener-Policy") // with a sandbox, engines refuse the page: see policy
		}
	}
	if to := h.Get("Location"); to != "" {
		base, _ := url.Parse(a.s.origin)
		u, err := base.Parse(to)
		if err != nil || (u.Scheme != base.Scheme || u.Host != base.Host) && !(a.media && u.Scheme == "https") {
			h.Del("Location")
			status = http.StatusBadGateway
		}
	}
	a.ResponseWriter.WriteHeader(status)
}

// refuse answers a frame in place of a file that isn't safely sandboxed.
func (a *answer) refuse(status int) {
	if status < 400 {
		status = http.StatusBadGateway
	}
	slog.Warn("loopback: refused", "why", "a frame without a safe sandbox")
	a.refused = true
	h := a.Header()
	clear(h)
	for name, v := range a.policy {
		h[name] = v
	}
	h.Set("Cache-Control", "no-store")
	http.Error(a.ResponseWriter, "refused", status)
}

func (a *answer) Write(p []byte) (int, error) {
	if !a.done {
		a.WriteHeader(http.StatusOK)
	}
	if a.refused {
		return len(p), nil
	}
	return a.ResponseWriter.Write(p)
}
