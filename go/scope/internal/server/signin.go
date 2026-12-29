// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	// callbackPath is where the provider sends the browser back to. The fort's client
	// must have it registered: https://<fort>/auth/callback.
	callbackPath  = "/auth/callback"
	signInTimeout = 25 * time.Second
	maxBack       = 2048
)

// The reasons that the page may show. The provider's own text never gets there.
const (
	signInExpired  = "expired"  // unknown, used up, or another browser's
	signInDeclined = "declined" // the provider said no
	signInFailed   = "failed"
)

// localPath is raw if it is a path on this very origin, else "/". Browsers read a
// backslash as a slash and drop tabs and newlines, so none of those is let through.
func localPath(raw string) string {
	if len(raw) > maxBack || !strings.HasPrefix(raw, "/") || strings.HasPrefix(raw, "//") ||
		strings.ContainsFunc(raw, func(r rune) bool { return r <= ' ' || r == '\\' || r == 0x7f }) {
		return "/"
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "" || u.Host != "" || u.User != nil || u.Opaque != "" ||
		strings.HasPrefix(u.Path, "//") || strings.Contains(u.Path, "\\") || u.Path == callbackPath {
		return "/"
	}
	return raw
}

// pageOrigin is the origin that the page of r is at, for the callback's address.
// Browsers name it in Origin, which a page can't change.
func (s *Server) pageOrigin(r *http.Request) (string, bool) {
	if len(r.Header.Values("Origin")) != 1 || !s.ownOrigin(r) {
		return "", false
	}
	u, err := url.Parse(r.Header.Get("Origin"))
	if err != nil {
		return "", false
	}
	return u.Scheme + "://" + u.Host, true
}

// forged: a browser sends our cookie along with whatever asks for it on the same
// site, which other forts' subdomains are too. So a change needs to come from our page.
func (s *Server) forged(r *http.Request, fort string) bool {
	switch r.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return false
	}
	return s.Browser != nil && s.Browser.find(fort, r.Header) != nil && !s.ownPage(r)
}

// signIn serves /forts/{fort}/api/sign-in, sign-in/start and sign-out. It returns
// false for any other route.
func (s *Server) signIn(w http.ResponseWriter, r *http.Request, fort, rest string) bool {
	if s.Browser == nil || fort != s.Browser.fort {
		return false
	}
	switch {
	case rest == "sign-in":
		if allow(w, r, "GET") {
			s.signInMethods(w, r, fort)
		}
	case rest == "sign-in/start":
		if allow(w, r, "POST") {
			s.startSignIn(w, r, fort)
		}
	case rest == "sign-out":
		if allow(w, r, "POST") {
			s.signOut(w, r, fort)
		}
	default:
		return false
	}
	return true
}

// signInMethods tells the page what to offer.
func (s *Server) signInMethods(w http.ResponseWriter, r *http.Request, fort string) {
	w.Header().Set("Cache-Control", "no-store")
	f, err := s.Lookup(r.Context(), fort)
	if err != nil {
		fail(w, err)
		return
	}
	oidc := false
	if f.PylonURL() != "" {
		ctx, cancel := context.WithTimeout(r.Context(), signInTimeout)
		defer cancel()
		if oidc, err = s.Browser.identity.Offered(ctx, f.PylonURL()); err != nil {
			slog.Warn("sign-in methods not found", "fort", fort, "error", err)
			http.Error(w, "the fort doesn't answer", http.StatusBadGateway)
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"oidc": oidc, "password": s.Auth.SignIn(fort) != ""})
}

func (s *Server) startSignIn(w http.ResponseWriter, r *http.Request, fort string) {
	w.Header().Set("Cache-Control", "no-store")
	origin, ok := s.pageOrigin(r)
	if !ok {
		foreign(w)
		return
	}
	var body struct {
		ReturnTo string `json:"return_to"`
	}
	if !readJSON(w, r, &body) {
		return
	}
	f, err := s.Lookup(r.Context(), fort)
	if err != nil || f.PylonURL() == "" {
		http.Error(w, "fort has no pylon", http.StatusNotFound)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), signInTimeout)
	defer cancel()
	page, c, err := s.Browser.begin(ctx, f.PylonURL(), origin, localPath(body.ReturnTo))
	if err != nil {
		slog.Warn("sign-in not started", "fort", fort, "error", err)
		http.Error(w, "the fort's sign-in doesn't answer", http.StatusBadGateway)
		return
	}
	http.SetCookie(w, c)
	writeJSON(w, http.StatusOK, map[string]any{"auth_url": page})
}

// signInCallback is where the browser comes back to with the code.
func (s *Server) signInCallback(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer") // the address holds the code
	back := func(path, problem string) {
		u, err := url.Parse(localPath(path))
		if err != nil {
			u = &url.URL{Path: "/"}
		}
		if problem != "" {
			q := u.Query()
			q.Set("sign_in_error", problem)
			u.RawQuery = q.Encode()
		}
		h.Set("Location", u.String())
		w.WriteHeader(http.StatusSeeOther)
	}
	a, q := s.Browser, r.URL.Query()
	if r.Method != http.MethodGet { // not HEAD either: it would use the attempt up
		w.Header().Set("Allow", "GET")
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	t, ok := a.take(r.Header, q.Get("state"))
	clearCookie(w, attemptName, r.Header)
	// RFC 9207: a provider that names itself must be the one that was asked.
	if iss := q.Get("iss"); !ok || iss != "" && iss != t.login.Issuer {
		slog.Warn("sign-in callback refused: it matches no attempt of this browser")
		back(t.back, signInExpired)
		return
	}
	if q.Get("error") != "" || q.Get("code") == "" {
		slog.Info("the provider didn't sign the user in")
		back(t.back, signInDeclined)
		return
	}
	f, err := s.Lookup(r.Context(), a.fort)
	if err != nil {
		back(t.back, signInFailed)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), signInTimeout)
	defer cancel()
	c, err := a.complete(ctx, f.PylonURL(), t, q.Get("code"))
	if err != nil {
		slog.Warn("sign-in failed", "error", err)
		back(t.back, signInFailed)
		return
	}
	// The browser's earlier session, maybe someone else's, ends with its shells.
	s.endBrowser(r)
	http.SetCookie(w, c)
	s.Wake()
	back(t.back, "")
}

// endBrowser signs the browser's session out, with the user's shells and streams:
// before, and again after for one that connected in between.
func (s *Server) endBrowser(r *http.Request) {
	b := s.Browser.find(s.Browser.fort, r.Header)
	if b == nil {
		return
	}
	cookie := r.Header.Get("Cookie")
	s.endUser(&b.owner, cookie)
	s.Browser.signOut(r.Header)
	s.endUser(&b.owner, cookie)
}

// signOut ends the browser's session here, at the fort and at the provider. One of the
// fort's own sign-in service ends there: the page asks that one itself.
func (s *Server) signOut(w http.ResponseWriter, r *http.Request, _ string) {
	w.Header().Set("Cache-Control", "no-store")
	if !s.ownPage(r) {
		foreign(w)
		return
	}
	s.endBrowser(r)
	clearCookie(w, sessionName, r.Header)
	clearCookie(w, attemptName, r.Header)
	w.WriteHeader(http.StatusNoContent)
}
