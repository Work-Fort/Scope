// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/httpx"
)

// authService is the name the fort's sign-in service is proxied under. A service
// that calls itself that is never it.
const authService = "auth"

// maxServiceList is the most that is read of Pylon's service list.
const maxServiceList = 16 << 20

// fortAPI serves /forts/{fort}/api/{rest}: Scope's own routes first, then the
// services.
func (s *Server) fortAPI(w http.ResponseWriter, r *http.Request, fort, rest string) {
	if s.forged(r, fort) {
		foreign(w)
		return
	}
	if s.signIn(w, r, fort, rest) {
		return
	}
	switch {
	case rest == "services":
		if allow(w, r, "GET") {
			s.fortServices(w, r, fort)
		}
	case rest == "session":
		if allow(w, r, "GET") {
			s.fortSession(w, r, fort)
		}
	case rest == "theme":
		if allow(w, r, "GET") {
			s.tracked(w, func(w http.ResponseWriter) *domain.ProxyError { return s.pylon(w, r, fort, "/api/theme", "", nil, nil) })
		}
	case rest == "fort-icon":
		if allow(w, r, "GET", "PUT", "DELETE") {
			s.tracked(w, func(w http.ResponseWriter) *domain.ProxyError { return s.fortIcon(w, r, fort) })
		}
	case rest == "token-settings":
		if allow(w, r, "GET") {
			s.tokenSettings(w, r, fort)
		}
	case rest == "ceremony-origins":
		if allow(w, r, "GET") {
			s.tracked(w, func(w http.ResponseWriter) *domain.ProxyError { return s.ceremonyOrigins(w, r, fort) })
		}
	case rest == "shared-ui" || strings.HasPrefix(rest, "shared-ui/"):
		// Before the services: none of them can ever answer for the shared UI.
		if allow(w, r, "GET") {
			s.tracked(w, func(w http.ResponseWriter) *domain.ProxyError {
				return s.sharedUI(w, r, fort, strings.TrimPrefix(rest, "shared-ui"))
			})
		}
	case rest == "apps/launch":
		if allow(w, r, "POST") {
			s.tracked(w, func(w http.ResponseWriter) *domain.ProxyError { return s.launchApp(w, r, fort) })
		}
	case rest == "previews":
		if allow(w, r, "POST") {
			s.tracked(w, func(w http.ResponseWriter) *domain.ProxyError { return s.openPreview(w, r, fort) })
		}
	case strings.HasPrefix(rest, "previews/"):
		if allow(w, r, "DELETE") {
			s.tracked(w, func(w http.ResponseWriter) *domain.ProxyError {
				return s.endPreview(w, r, fort, strings.TrimPrefix(rest, "previews/"))
			})
		}
	case strings.HasPrefix(rest, "maintenance-notices/"):
		if allow(w, r, "POST") {
			s.tracked(w, func(w http.ResponseWriter) *domain.ProxyError { return s.dismissNotice(w, r, fort, rest) })
		}
	case rest == "admin/services" || strings.HasPrefix(rest, "admin/services/"):
		s.tracked(w, func(w http.ResponseWriter) *domain.ProxyError {
			return s.adminServices(w, r, fort, strings.TrimPrefix(rest, "admin"))
		})
	case rest == "catalog-sources":
		if allow(w, r, "GET") {
			s.tracked(w, func(w http.ResponseWriter) *domain.ProxyError {
				return s.pylon(w, r, fort, "/api/catalog-sources", "", nil, nil)
			})
		}
	case rest == "admin/catalog-sources" || strings.HasPrefix(rest, "admin/catalog-sources/"):
		s.tracked(w, func(w http.ResponseWriter) *domain.ProxyError { return s.adminCatalogSources(w, r, fort, rest) })
	case rest == "admin/telemetry" || rest == "admin/update-notices":
		if allow(w, r, "GET", "PATCH") {
			s.tracked(w, func(w http.ResponseWriter) *domain.ProxyError { return s.adminSetting(w, r, fort, "/api/"+rest) })
		}
	default:
		s.tracked(w, func(w http.ResponseWriter) *domain.ProxyError { return s.service(w, r, fort, rest) })
	}
}

// tracked counts a proxied request by its outcome.
func (s *Server) tracked(w http.ResponseWriter, f func(http.ResponseWriter) *domain.ProxyError) {
	rec := &recorder{ResponseWriter: w, status: http.StatusOK}
	failed := false
	defer func() { s.metrics.record(rec.status, failed) }() // also when the answer breaks off
	if err := f(rec); err != nil {
		failed = true
		if err.Cause != nil {
			s.log().Warn("proxy: "+err.Text, "error", err.Cause)
		}
	}
}

func (s *Server) fortServices(w http.ResponseWriter, r *http.Request, fort string) {
	ctx := r.Context()
	who, signedOut := s.session(ctx, fort, r.Header)
	services := s.services(ctx, fort)
	// Pylon decides which hosted services and notices a caller sees; the answer is theirs only.
	var own domain.CallerCatalog
	if f, err := s.Lookup(ctx, fort); err == nil && f.PylonURL() != "" {
		own = s.state(fort).ForCaller(ctx, f, s.Auth.Token(ctx, fort, r.Header))
		for _, h := range own.Hosted {
			if !slices.ContainsFunc(services, func(x domain.TrackedService) bool { return x.Name == h.Name }) {
				services = append(services, h)
			}
		}
	}
	out := map[string]any{"fort": fort, "services": domain.FilterForRole(services, who.Role), "conflicts": []any{}}
	if u := s.Auth.SignIn(fort); u != "" {
		out["passport_url"] = u
	}
	// Pylon tells these to signed-in callers only, and so does Scope.
	if signedOut == nil {
		d := s.state(fort).TokenDefaults()
		if d.Audience != "" {
			out["oidc_audience"] = d.Audience
		}
		if d.JWKSURL != "" {
			out["oidc_jwks_url"] = d.JWKSURL
		}
		if own.Icon != nil {
			out["fort_icon"] = own.Icon
		}
		// Only here, never in what the shells of the fort are pushed (services_changed).
		if len(own.Notices) > 0 {
			out["maintenance_notices"] = own.Notices
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) fortSession(w http.ResponseWriter, r *http.Request, fort string) {
	ctx := r.Context()
	who, err := s.session(ctx, fort, r.Header)
	// The first sign-in: background work was waiting for a token.
	if err == nil && fort == s.main() && s.Auth.Background(ctx, fort) == "" {
		if token := s.Auth.Token(ctx, fort, r.Header); token != "" {
			s.refresh(ctx, fort, token)
		}
	}
	writeSession(w, who, err)
}

// target resolves a service of the fort. Hosted services are not proxied: they
// answer like ones that don't exist.
func (s *Server) target(r *http.Request, fort, rest string) (t domain.ProxyTarget, name string, ok bool) {
	name, path, _ := strings.Cut(rest, "/")
	t.Path, t.Query = "/"+path, r.URL.RawQuery
	if n, err := url.PathUnescape(name); err == nil {
		name = n
	}
	ctx := r.Context()
	// The signature of signed media is its authorization.
	t.SignedMedia = (r.Method == http.MethodGet || r.Method == http.MethodHead) && !websocket.IsWebSocketUpgrade(r) &&
		domain.IsSignedMedia(t.Path, t.Query)
	if name == authService {
		if t.Base = s.Auth.SignIn(fort); t.Base == "" {
			return t, name, false
		}
		if !t.SignedMedia {
			t.Bearer, t.SessionCookie = s.Auth.Token(ctx, fort, r.Header), true
		}
		return t, name, true
	}
	for _, svc := range s.services(ctx, fort) {
		if svc.Name == name && !svc.Hosted() {
			t.Base = svc.BaseURL
			if !t.SignedMedia {
				t.Bearer = s.Auth.ServiceToken(ctx, fort, svc, r.Header)
			}
			return t, name, true
		}
	}
	return t, name, false
}

// service proxies one request to a service, WebSockets included. One from another
// origin is refused before anything is done with its cookie: browsers send that
// along, and CORS doesn't cover WebSockets.
func (s *Server) service(w http.ResponseWriter, r *http.Request, fort, rest string) *domain.ProxyError {
	if hasDotSegment(rest) {
		http.Error(w, "invalid path", http.StatusBadRequest)
		return nil
	}
	if websocket.IsWebSocketUpgrade(r) && !s.ownOrigin(r) {
		foreign(w)
		return nil
	}
	t, name, ok := s.target(r, fort, rest)
	if !ok {
		return s.unknown(w, r, fort, name)
	}
	if websocket.IsWebSocketUpgrade(r) {
		s.Proxy.WebSocket(w, r, t, name)
		return nil
	}
	to, sent := w, r
	if name == authService {
		defer s.authRequest(r, fort, t.Path)()
		to, sent = s.signInRequest(w, r, fort, &t)
	}
	err := s.Proxy.Forward(to, sent, t)
	if rec, ok := w.(*recorder); ok && rec.status == http.StatusUnauthorized {
		s.Auth.Refused(fort, t.Bearer, r.Header)
	}
	return err
}

func (s *Server) unknown(w http.ResponseWriter, r *http.Request, fort, name string) *domain.ProxyError {
	err := &domain.ProxyError{Status: http.StatusBadGateway, Text: "service not found: " + name}
	if name == authService {
		err.Text = "auth service not available"
	}
	// The private host knows no services of a fort before the sign-in.
	if s.App {
		if _, err := s.Auth.Session(r.Context(), fort, r.Header); err != nil {
			http.Error(w, "not signed in", http.StatusUnauthorized)
			return nil
		}
	}
	httpx.Refuse(w, err.Status, err.Text)
	return err
}

// fortWS serves /forts/{fort}/ws/{service}/{path}: WebSockets only, and as in
// service only from Scope's own origin.
func (s *Server) fortWS(w http.ResponseWriter, r *http.Request, fort, rest string) {
	if !websocket.IsWebSocketUpgrade(r) || hasDotSegment(rest) {
		http.Error(w, "WebSocket requests only", http.StatusBadRequest)
		return
	}
	if !s.ownOrigin(r) {
		foreign(w)
		return
	}
	t, name, ok := s.target(r, fort, rest)
	if !ok {
		s.unknown(w, r, fort, name)
		return
	}
	s.Proxy.WebSocket(w, r, t, name)
}

// ask is askFor for one of Pylon's JSON answers.
func (s *Server) ask(w http.ResponseWriter, r *http.Request, fort, path, query string, h http.Header, body []byte) (*http.Response, *domain.ProxyError) {
	return s.askFor(w, r, fort, "application/json", path, query, h, body)
}

// askFor sends a request to the fort's Pylon with the caller's token. It has
// answered itself when resp is nil.
func (s *Server) askFor(w http.ResponseWriter, r *http.Request, fort, accept, path, query string, h http.Header, body []byte) (*http.Response, *domain.ProxyError) {
	ctx := r.Context()
	f, err := s.Lookup(ctx, fort)
	if err != nil || f.PylonURL() == "" {
		http.Error(w, "fort has no pylon", http.StatusNotFound)
		return nil, nil
	}
	if h == nil {
		h = http.Header{}
	}
	h.Set("Accept", accept)
	token := s.Auth.Token(ctx, fort, r.Header)
	method := r.Method
	if method == http.MethodHead {
		method = http.MethodGet
	}
	resp, perr := s.Proxy.Do(ctx, method, domain.ProxyTarget{Base: f.PylonURL(), Path: path, Query: query, Bearer: token}, h, body)
	if perr != nil {
		httpx.Refuse(w, perr.Status, perr.Text)
		return nil, perr
	}
	if resp.StatusCode == http.StatusUnauthorized {
		s.Auth.Refused(fort, token, r.Header)
	}
	return resp, nil
}

// pylon passes Pylon's answer on as it is.
func (s *Server) pylon(w http.ResponseWriter, r *http.Request, fort, path, query string, h http.Header, body []byte) *domain.ProxyError {
	resp, err := s.ask(w, r, fort, path, query, h, body)
	if resp != nil {
		httpx.Answer(w, resp)
	}
	return err
}

// fortIcon passes the fort's own icon on, and changes of it. Only for a user who is
// signed in, and with their token: Pylon must never answer for Scope itself. That
// comes before anything else, so a browser that still has the picture gets 401 and
// not 304 after a sign-out.
func (s *Server) fortIcon(w http.ResponseWriter, r *http.Request, fort string) *domain.ProxyError {
	ctx := r.Context()
	if _, err := s.session(ctx, fort, r.Header); err != nil || s.Auth.Token(ctx, fort, r.Header) == "" {
		w.Header().Set("Cache-Control", "no-store")
		http.Error(w, "not signed in", http.StatusUnauthorized)
		return nil
	}
	const path = "/api/fort-icon"
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		h, query := http.Header{}, url.Values{}
		for _, v := range r.Header.Values("If-None-Match") {
			h.Add("If-None-Match", v)
		}
		// The shell also names the version, for the browser's cache only.
		if size := r.URL.Query()["size"]; len(size) > 0 {
			query["size"] = size
		}
		resp, perr := s.askFor(w, r, fort, "image/png", path, query.Encode(), h, nil)
		if resp != nil {
			httpx.Answer(w, resp)
		}
		return perr
	}
	if !s.ownPage(r) {
		foreign(w)
		return nil
	}
	h, body := http.Header{}, []byte(nil)
	if r.Method == http.MethodPut {
		var ok bool
		if body, ok = httpx.ReadBody(w, r); !ok {
			return nil
		}
		h.Set("Content-Type", "application/octet-stream") // Pylon looks at the picture itself
	}
	resp, perr := s.ask(w, r, fort, path, "", h, body)
	if resp == nil {
		return perr
	}
	if resp.StatusCode/100 == 2 { // the open shells show it at once
		s.refresh(ctx, fort, s.Auth.Token(ctx, fort, r.Header))
	}
	httpx.Answer(w, resp)
	return nil
}

// tokenSettings tells a signed-in user what an app on another server checks the fort's
// tokens with. A page can't ask the issuer itself: that is another origin.
func (s *Server) tokenSettings(w http.ResponseWriter, r *http.Request, fort string) {
	w.Header().Set("Cache-Control", "no-store")
	if _, err := s.session(r.Context(), fort, r.Header); err != nil {
		http.Error(w, "not signed in", http.StatusUnauthorized)
		return
	}
	f, err := s.Lookup(r.Context(), fort)
	if err != nil {
		s.fail(w, err)
		return
	}
	var issuer, keys string
	if f.PylonURL() != "" {
		ctx, cancel := context.WithTimeout(r.Context(), signInTimeout)
		defer cancel()
		if issuer, keys, err = s.TokenSettings(ctx, f.PylonURL()); err != nil {
			s.log().Warn("token settings not found", "fort", fort, "error", err)
			httpx.Refuse(w, http.StatusBadGateway, "the fort doesn't answer")
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"issuer_url": issuer, "jwks_url": keys})
}

// dismissNotice hides one revision of a maintenance notice from the caller, on all their
// devices: Pylon keeps that, for whoever the token says. So it is never sent without one.
func (s *Server) dismissNotice(w http.ResponseWriter, r *http.Request, fort, rest string) *domain.ProxyError {
	id, _ := strings.CutPrefix(rest, "maintenance-notices/")
	id, ok := strings.CutSuffix(id, "/dismiss")
	if !ok || strings.Contains(id, "/") {
		http.NotFound(w, r)
		return nil
	}
	id, err := url.PathUnescape(id)
	if err != nil || id == "" || id == "." || id == ".." || strings.ContainsFunc(id, func(c rune) bool { return c < ' ' || c == 0x7f || c == '/' || c == '\\' }) {
		http.Error(w, "invalid notice id", http.StatusBadRequest)
		return nil
	}
	header, body, ok := s.ownChange(w, r)
	if !ok {
		return nil
	}
	if body, err = s.DismissMaintenanceNotice(body); err != nil {
		http.Error(w, "invalid request", http.StatusBadRequest)
		return nil
	}
	token := s.Auth.Token(r.Context(), fort, r.Header)
	if _, err := s.session(r.Context(), fort, r.Header); err != nil || token == "" {
		http.Error(w, "not signed in", http.StatusUnauthorized)
		return nil
	}
	resp, perr := s.ask(w, r, fort, "/api/maintenance-notices/"+url.PathEscape(id)+"/dismiss", "", header, body)
	if resp == nil {
		return perr
	}
	// Before the answer, after which the shell may ask for the services. Whatever Pylon
	// says: when it refuses, the notices have changed.
	s.state(fort).Recheck(token)
	httpx.Answer(w, resp)
	return nil
}

// ceremonyOrigins reads the origins registered for hardware-key ceremonies from
// Pylon at every call, never from the services Scope keeps: a ceremony must not
// open on a registration that has changed since.
func (s *Server) ceremonyOrigins(w http.ResponseWriter, r *http.Request, fort string) *domain.ProxyError {
	resp, perr := s.ask(w, r, fort, "/api/services", "", nil, nil)
	if resp == nil {
		return perr
	}
	if resp.StatusCode/100 != 2 {
		httpx.Answer(w, resp)
		return nil
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxServiceList+1))
	var origins []byte
	if err == nil && len(body) <= maxServiceList {
		origins, err = s.CeremonyOrigins(body)
	}
	if err != nil || origins == nil {
		perr := &domain.ProxyError{Status: http.StatusBadGateway, Text: "unreadable service list", Cause: err}
		httpx.Refuse(w, perr.Status, perr.Text)
		return perr
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.Write(origins)
	return nil
}

// fromOwnPage: a cookie doesn't say that a request is from Scope's own page, as a
// hosted service may be on the same site. Browsers name the caller in
// Sec-Fetch-Site; without it, the JSON type is what another origin can't send
// without a CORS preflight, which Scope never grants.
func fromOwnPage(h http.Header) bool {
	return isJSON(h) &&
		(len(h.Values("Sec-Fetch-Site")) == 0 || h.Get("Sec-Fetch-Site") == "same-origin")
}

func isJSON(h http.Header) bool {
	t, _, _ := strings.Cut(h.Get("Content-Type"), ";")
	return strings.EqualFold(strings.TrimSpace(t), "application/json")
}

// launchApp asks Pylon to open an app for the caller. The answer carries a
// single-use ticket: never log it.
func (s *Server) launchApp(w http.ResponseWriter, r *http.Request, fort string) *domain.ProxyError {
	if !fromOwnPage(r.Header) {
		http.Error(w, "not a request of the app's own page", http.StatusForbidden)
		return nil
	}
	body, ok := httpx.ReadBody(w, r)
	if !ok {
		return nil
	}
	return s.pylon(w, r, fort, "/api/apps/launch", "", http.Header{"Content-Type": {"application/json"}}, body)
}

// adminServices passes Pylon's service-admin API on, for the routes it has. A
// change shows in the shells at once.
func (s *Server) adminServices(w http.ResponseWriter, r *http.Request, fort, rest string) *domain.ProxyError {
	path := adminServicesPath(r.Method, rest)
	if path == "" {
		name := strings.TrimPrefix(strings.TrimRight(rest, "/"), "/services/")
		if name != "/services" && name != "probe" && !isServiceRef(name) {
			http.Error(w, "invalid service id", http.StatusBadRequest)
			return nil
		}
		w.WriteHeader(http.StatusMethodNotAllowed)
		return nil
	}
	h := http.Header{}
	if t := r.Header.Get("Content-Type"); t != "" {
		h.Set("Content-Type", t)
	}
	body, ok := httpx.ReadBody(w, r)
	if !ok {
		return nil
	}
	resp, perr := s.ask(w, r, fort, path, r.URL.RawQuery, h, body)
	if resp == nil {
		return perr
	}
	if r.Method != http.MethodGet && !strings.HasSuffix(path, "/probe") && resp.StatusCode/100 == 2 {
		s.refresh(r.Context(), fort, s.Auth.Token(r.Context(), fort, r.Header))
	}
	httpx.Answer(w, resp)
	return nil
}

// adminSetting passes on one of the fort's opt-in settings, usage telemetry or
// update notices, which Pylon keeps and lets only operators read and change.
func (s *Server) adminSetting(w http.ResponseWriter, r *http.Request, fort, path string) *domain.ProxyError {
	header, body, ok := s.ownChange(w, r)
	if !ok {
		return nil
	}
	return s.pylon(w, r, fort, path, "", header, body)
}

// adminCatalogSources passes on a change of the fort's app sources. Pylon keeps
// the list and lets Fort admins change it.
func (s *Server) adminCatalogSources(w http.ResponseWriter, r *http.Request, fort, rest string) *domain.ProxyError {
	id, one := strings.CutPrefix(rest, "admin/catalog-sources/")
	methods := []string{"GET", "POST"}
	if one {
		if !isServiceRef(id) {
			http.Error(w, "invalid source id", http.StatusBadRequest)
			return nil
		}
		methods = []string{"GET", "PATCH", "DELETE"}
	}
	if !allow(w, r, methods...) {
		return nil
	}
	header, body, ok := s.ownChange(w, r)
	if !ok {
		return nil
	}
	return s.pylon(w, r, fort, "/api/"+rest, "", header, body)
}

// ownChange reads the JSON of a change, which only Scope's own page may make. A
// GET has none, and neither has a DELETE. Not ok: it has answered.
func (s *Server) ownChange(w http.ResponseWriter, r *http.Request) (header http.Header, body []byte, ok bool) {
	if r.Method == http.MethodGet || r.Method == http.MethodHead {
		return nil, nil, true
	}
	if !s.ownPage(r) {
		foreign(w)
		return nil, nil, false
	}
	if r.Method == http.MethodDelete {
		return nil, nil, true
	}
	if !isJSON(r.Header) {
		http.Error(w, "send application/json", http.StatusUnsupportedMediaType)
		return nil, nil, false
	}
	if body, ok = httpx.ReadBody(w, r); !ok {
		return nil, nil, false
	}
	return http.Header{"Content-Type": {"application/json"}}, body, true
}
