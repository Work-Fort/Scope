// SPDX-License-Identifier: Apache-2.0

// Package server is Scope's backend for web/shell: the shell's files, the
// /api and /forts/{fort}/api routes and the /ws/shell push channel. The web
// server and the apps' private host both run it, with another Auth.
package server

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"io/fs"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// Options of a Server. Ports, Store, Auth, Fort and Web are required.
type Options struct {
	Ports
	Store domain.Store
	Auth  Auth
	// Fort is the fort that background work follows. The routes without a fort
	// (/api/session, /api/services, /ws/shell) are about it.
	Fort string
	Web  fs.FS
	// PublicOrigin is the origin browsers open the shell at; "": the host that a
	// request was sent to.
	PublicOrigin string
	// SessionCheck is how often an open shell's session is checked again; 0: 30 s.
	SessionCheck time.Duration

	// App: this is an app's private host, which has the one user's stored sign-in
	// and any fort they are signed in to.
	App bool
	// Browser signs browsers in with OpenID Connect; Auth is then the same one. nil:
	// this server doesn't.
	Browser *BrowserAuth
	// OwnStreams: native code reads the notification streams (Android's service,
	// which outlives the page) and hands their frames to ApplyFrame.
	OwnStreams bool
	// ServicesChanged tells native code that the main fort's services changed; nil
	// is fine. It is called on a goroutine of its own.
	ServicesChanged func()
	// Previews shows Live Design previews in an app's page; the web server has none, as
	// there Pylon serves them.
	Previews Previews
	// Lookup finds a fort's configuration. Without it, that is the store's.
	Lookup func(ctx context.Context, name string) (domain.Fort, error)
	// OnlyFort: requests for any other fort than Fort get 404, also for one that the
	// store has.
	OnlyFort bool
	// Log is where the server logs; nil: slog.Default().
	Log *slog.Logger
	// List answers /api/forts.
	List func(ctx context.Context) (any, error)
}

// Server is an http.Handler. Run does its background work.
type Server struct {
	Options
	// store: notifications, preferences and replay cursors belong to a user. Reach
	// them through ForOwner only.
	store   domain.Store
	hub     *hub // the fort's services
	users   users
	metrics metrics
	wake    chan struct{}
	// switched: the main fort is another one, so Run leaves the earlier one alone.
	switched chan struct{}

	mu    sync.Mutex
	fort  string // see main
	forts map[string]*fortState

	preview previewState
}

type fortState struct {
	Discovery
	refreshing sync.Mutex // one request looks, the others wait for it

	mu        sync.Mutex // never held while the fort is asked
	refreshed time.Time
	forgotten int // counts Forget: a look from before it doesn't count as one
}

func New(o Options) *Server {
	if o.SessionCheck == 0 {
		o.SessionCheck = 30 * time.Second
	}
	if o.Lookup == nil {
		o.Lookup = o.Store.GetFort
	}
	if o.List == nil {
		o.List = func(ctx context.Context) (any, error) { return o.Store.ListForts(ctx) }
	}
	if o.Browser != nil {
		o.Browser.secure, o.Browser.logger = secureOrigin(o.PublicOrigin), o.Log
	}
	s := &Server{Options: o, store: o.Store, fort: o.Fort, hub: newHub(), wake: make(chan struct{}, 1), switched: make(chan struct{}, 1),
		forts: map[string]*fortState{}}
	s.users.streams, s.users.connected = s.streams, map[domain.Owner]*user{}
	if o.App {
		s.users.addLocked(domain.Owner{Fort: o.Fort}) // Run starts the streams
	}
	s.state(o.Fort)
	s.checkStore(context.Background())
	return s
}

func (s *Server) log() *slog.Logger { return cmp.Or(s.Log, slog.Default()) }

func (s *Server) state(fort string) *fortState {
	s.mu.Lock()
	defer s.mu.Unlock()
	f := s.forts[fort]
	if f == nil {
		f = &fortState{Discovery: s.NewDiscovery()}
		s.forts[fort] = f
	}
	return f
}

// main is the fort whose services, streams and shells the background work keeps. On
// the web server it is always Options.Fort. A request or stream that uses it more
// than once must ask once: an app can switch in between.
func (s *Server) main() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.fort
}

// Switch makes fort the main one of an app. The streams and shells of the earlier one
// end, and with them its badge counts, so nothing of it reaches the page of the new one.
func (s *Server) Switch(fort string) {
	s.mu.Lock()
	same := s.fort == fort
	s.fort = fort
	s.mu.Unlock()
	if same || !s.App {
		return
	}
	s.dropPreview("")
	s.Renew()
	select {
	case s.switched <- struct{}{}:
	default:
	}
	s.Wake()
	if s.ServicesChanged != nil {
		go s.ServicesChanged()
	}
}

// Renew ends the shells, streams and badge counts of an app's user, and begins new ones:
// of another fort, or of one that was signed out for good.
func (s *Server) Renew() {
	s.dropPreview("")
	s.users.switchLocal(domain.Owner{Fort: s.main()}, !s.OwnStreams)
}

// reachLimit is how long a fort may take to show that it is there.
const reachLimit = 4 * time.Second

// Reachable tells whether anything answers at a fort's address. It sends no token.
func (s *Server) Reachable(ctx context.Context, fort string) bool {
	f, err := s.Lookup(ctx, fort)
	if err != nil {
		return false
	}
	t := domain.ProxyTarget{Base: f.PylonURL(), Path: "/api/services"}
	if t.Base == "" {
		if len(f.Services) == 0 {
			return false
		}
		t = domain.ProxyTarget{Base: strings.TrimRight(f.Services[0].URL, "/"), Path: "/ui/health"}
	}
	ctx, cancel := context.WithTimeout(ctx, reachLimit)
	defer cancel()
	resp, perr := s.Proxy.Do(ctx, http.MethodGet, t, http.Header{"Accept": {"application/json"}}, nil)
	if perr != nil {
		return false
	}
	resp.Body.Close()
	return resp.StatusCode < http.StatusInternalServerError
}

func (s *Server) discoveryErrors() (n uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, f := range s.forts {
		n += f.Errors()
	}
	return n
}

// services are the fort-wide services of exactly this fort. Background work
// keeps those of the main fort current. Only the private host has others: it
// looks when asked, at most every 10 s.
func (s *Server) services(ctx context.Context, fort string) []domain.TrackedService {
	if fort == s.main() {
		found := s.state(fort).Services()
		if len(found) > 0 || !s.App {
			return found
		}
	} else if !s.App {
		return nil
	}
	if _, err := s.Lookup(ctx, fort); err != nil {
		return nil
	}
	f := s.state(fort)
	f.refreshing.Lock()
	defer f.refreshing.Unlock()
	f.mu.Lock()
	due, forgotten := time.Since(f.refreshed) >= 10*time.Second, f.forgotten
	f.mu.Unlock()
	if due {
		s.refresh(ctx, fort, s.Auth.Background(ctx, fort))
		f.mu.Lock()
		if f.forgotten == forgotten {
			f.refreshed = time.Now()
		}
		f.mu.Unlock()
	}
	return f.Services()
}

// refresh reads a fort's services now and tells the shells what changed.
func (s *Server) refresh(ctx context.Context, fort, token string) {
	f, err := s.Lookup(ctx, fort)
	if err != nil {
		return
	}
	d := s.state(fort).Discovery
	changed, outcome, signIn := d.Refresh(ctx, f, token)
	switch outcome {
	case domain.DiscoveryAuthRequired:
		s.Auth.SignInFound(fort, signIn)
	case domain.DiscoveryExpired:
		s.Auth.RejectBackground(fort, token)
	}
	if changed && fort == s.main() {
		s.hub.services(fort, d.Services())
		if s.ServicesChanged != nil {
			go s.ServicesChanged()
		}
	}
}

// Wake makes the background work look again at once, after a sign-in or -out.
// Forget also drops what is known of a fort's services.
func (s *Server) Wake() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

func (s *Server) Forget(fort string) {
	s.dropPreview(fort)
	f := s.state(fort)
	f.Clear()
	f.mu.Lock()
	f.refreshed = time.Time{}
	f.forgotten++
	f.mu.Unlock()
	if fort == s.main() {
		s.hub.services(fort, nil)
	}
	s.Wake()
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	w.Write(encode(v))
}

// encode is v's JSON as serde writes it: no HTML escapes and no newline.
func encode(v any) []byte {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		slog.Error("answer not encoded", "error", err)
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n"))
}

func (s *Server) fail(w http.ResponseWriter, err error) {
	s.log().Error("request failed", "error", err)
	http.Error(w, err.Error(), http.StatusInternalServerError)
}

// allow answers 405 for other methods. HEAD goes with GET.
func allow(w http.ResponseWriter, r *http.Request, methods ...string) bool {
	if slices.Contains(methods, r.Method) || r.Method == http.MethodHead && slices.Contains(methods, http.MethodGet) {
		return true
	}
	w.Header().Set("Allow", strings.Join(methods, ","))
	w.WriteHeader(http.StatusMethodNotAllowed)
	return false
}

// ServeHTTP routes by the path as it was sent. A ServeMux would clean it, and
// the proxy must pass on what came.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p := r.URL.EscapedPath()
	switch p {
	case "/v1/health":
		if allow(w, r, "GET") {
			s.health(w, r)
		}
		return
	case "/ws/shell":
		if allow(w, r, "GET") {
			s.shell(w, r)
		}
		return
	case "/api/forts":
		if allow(w, r, "GET") {
			forts, err := s.List(r.Context())
			if err != nil {
				s.fail(w, err)
				return
			}
			writeJSON(w, http.StatusOK, forts)
		}
		return
	case "/api/session":
		if allow(w, r, "GET") {
			who, err := s.session(r.Context(), s.main(), r.Header)
			writeSession(w, who, err)
		}
		return
	case "/api/services":
		if allow(w, r, "GET") {
			fort := s.main()
			who, _ := s.session(r.Context(), fort, r.Header)
			writeJSON(w, http.StatusOK, map[string]any{"services": domain.FilterForRole(s.services(r.Context(), fort), who.Role)})
		}
		return
	case "/api/notifications":
		if allow(w, r, "GET") {
			s.listNotifications(w, r)
		}
		return
	case "/api/notifications/read":
		if allow(w, r, "POST") {
			s.markRead(w, r)
		}
		return
	}
	if p == callbackPath && s.Browser != nil {
		s.signInCallback(w, r)
		return
	}
	if rest, ok := strings.CutPrefix(p, "/api/notifications/"); ok {
		if id, ok := strings.CutSuffix(rest, "/read"); ok && id != "" && !strings.Contains(id, "/") {
			if allow(w, r, "POST") {
				s.markOneRead(w, r, id)
			}
			return
		}
	}
	if name, ok := segment(p, "/api/preferences/"); ok {
		if allow(w, r, "GET", "PUT") {
			s.preference(w, r, name)
		}
		return
	}
	if rest, ok := strings.CutPrefix(p, "/forts/"); ok {
		raw, rest, _ := strings.Cut(rest, "/")
		fort, err := url.PathUnescape(raw)
		if s.OnlyFort && (err != nil || fort != s.Fort) {
			http.Error(w, "no such fort", http.StatusNotFound)
			return
		}
		if api, ok := strings.CutPrefix(rest, "api/"); ok && api != "" && fort != "" && err == nil {
			s.fortAPI(w, r, fort, api)
			return
		}
		if ws, ok := strings.CutPrefix(rest, "ws/"); ok && ws != "" && fort != "" && err == nil {
			s.fortWS(w, r, fort, ws)
			return
		}
	}
	s.web(w, r)
}

func segment(p, prefix string) (string, bool) {
	rest, ok := strings.CutPrefix(p, prefix)
	if !ok || rest == "" || strings.Contains(rest, "/") {
		return "", false
	}
	name, err := url.PathUnescape(rest)
	return name, err == nil
}

func init() {
	for ext, t := range map[string]string{
		".woff2": "font/woff2", ".woff": "font/woff", ".ico": "image/x-icon", ".map": "application/json",
		".webmanifest": "application/manifest+json", ".wav": "audio/wav", ".mp3": "audio/mpeg",
	} {
		mime.AddExtensionType(ext, t)
	}
}

// web serves the shell's files, and its index.html for any other path. As from
// scope-server, that comes with a 404 on the web server; an app's page would
// take it for an error, so the private host says 200.
func (s *Server) web(w http.ResponseWriter, r *http.Request) {
	if !allow(w, r, "GET") {
		return
	}
	name := strings.TrimPrefix(path.Clean("/"+r.URL.Path), "/")
	if info, err := fs.Stat(s.Web, name); name == "" || name == "index.html" || err != nil || info.IsDir() {
		s.framePolicy(w, r)
	}
	if name == "" || name == "index.html" {
		// ServeFileFS redirects /index.html to ./
		r = r.Clone(r.Context())
		r.URL.Path = "/"
		http.ServeFileFS(w, r, s.Web, "index.html")
		return
	}
	if info, err := fs.Stat(s.Web, name); err == nil && !info.IsDir() {
		http.ServeFileFS(w, r, s.Web, name)
		return
	}
	index, err := fs.ReadFile(s.Web, "index.html")
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(index)))
	if s.App {
		w.WriteHeader(http.StatusOK)
	} else {
		w.WriteHeader(http.StatusNotFound)
	}
	if r.Method != http.MethodHead {
		w.Write(index)
	}
}

// writeSession: a session that can't be checked is none.
func writeSession(w http.ResponseWriter, who domain.Caller, err error) {
	out := map[string]any{"authenticated": err == nil}
	if err == nil && who.Role != "" {
		out["role"] = who.Role
	}
	writeJSON(w, http.StatusOK, out)
}

const (
	defaultList = 20
	maxCritical = 100
)

func (s *Server) listNotifications(w http.ResponseWriter, r *http.Request) {
	who, ok := s.caller(w, r)
	if !ok {
		return
	}
	limit, before := int64(defaultList), (*int64)(nil)
	q := r.URL.Query()
	for key, set := range map[string]func(int64){"limit": func(n int64) { limit = n }, "before_id": func(n int64) { before = &n }} {
		if q.Has(key) {
			n, err := strconv.ParseInt(q.Get(key), 10, 64)
			if err != nil {
				http.Error(w, "invalid "+key, http.StatusBadRequest)
				return
			}
			set(n)
		}
	}
	store := s.store.ForOwner(who.Owner)
	list, err := store.ListNotifications(r.Context(), limit, before)
	if err != nil {
		s.fail(w, err)
		return
	}
	unread, _ := store.UnreadCount(r.Context())
	critical, _ := store.ListUnreadCritical(r.Context(), maxCritical)
	if critical == nil {
		critical = []domain.Notification{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"notifications": list, "unread": unread, "critical": critical})
}

// readJSON takes application/json only.
func readJSON(w http.ResponseWriter, r *http.Request, v any) bool {
	if t, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || t != "application/json" {
		http.Error(w, "Expected request with `Content-Type: application/json`", http.StatusUnsupportedMediaType)
		return false
	}
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 2<<20)).Decode(v) != nil {
		http.Error(w, "invalid JSON", http.StatusBadRequest)
		return false
	}
	return true
}

func (s *Server) markRead(w http.ResponseWriter, r *http.Request) {
	who, ok := s.changer(w, r)
	if !ok {
		return
	}
	var body map[string]any
	if !readJSON(w, r, &body) {
		return
	}
	upTo, _ := body["up_to_id"].(float64)
	if err := s.store.ForOwner(who.Owner).MarkRead(r.Context(), int64(upTo)); err != nil {
		s.fail(w, err)
	}
}

func (s *Server) markOneRead(w http.ResponseWriter, r *http.Request, raw string) {
	who, ok := s.changer(w, r)
	if !ok {
		return
	}
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil {
		http.Error(w, "invalid id", http.StatusBadRequest)
		return
	}
	changed, err := s.store.ForOwner(who.Owner).MarkOneRead(r.Context(), id)
	if err != nil {
		s.fail(w, err)
		return
	}
	read := domain.NotificationsRead{ReadIDs: []int64{}}
	if changed {
		read.ReadIDs = append(read.ReadIDs, id)
		s.users.event(who.Owner, domain.NotificationEvent{Read: &read})
	}
	writeJSON(w, http.StatusOK, read)
}

func (s *Server) preference(w http.ResponseWriter, r *http.Request, service string) {
	if r.Method == http.MethodPut {
		who, ok := s.changer(w, r)
		if !ok {
			return
		}
		var body map[string]any
		if !readJSON(w, r, &body) {
			return
		}
		level, _ := body["level"].(string)
		if err := s.store.ForOwner(who.Owner).SetPreference(r.Context(), service, domain.LevelFrom(level)); err != nil {
			s.fail(w, err)
		}
		return
	}
	who, ok := s.caller(w, r)
	if !ok {
		return
	}
	level, err := s.store.ForOwner(who.Owner).Preference(r.Context(), service)
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"service": service, "level": level})
}
