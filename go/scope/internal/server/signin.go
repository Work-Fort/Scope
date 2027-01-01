// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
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
	return s.Browser != nil && fort == s.Browser.fort && s.Browser.marked(r.Header) && !s.ownPage(r)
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
		s.fail(w, err)
		return
	}
	oidc := false
	if f.PylonURL() != "" {
		ctx, cancel := context.WithTimeout(r.Context(), signInTimeout)
		defer cancel()
		if oidc, err = s.Browser.identity.Offered(ctx, f.PylonURL()); err != nil {
			s.log().Warn("sign-in methods not found", "fort", fort, "error", err)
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
		s.log().Warn("sign-in not started", "fort", fort, "error", err)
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
		s.log().Warn("sign-in callback refused: it matches no attempt of this browser")
		back(t.back, signInExpired)
		return
	}
	if q.Get("error") != "" || q.Get("code") == "" {
		s.log().Info("the provider didn't sign the user in")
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
		s.log().Warn("sign-in failed", "error", err)
		back(t.back, signInFailed)
		return
	}
	// The browser's earlier login, maybe someone else's, ends with its shells. If the
	// fort's sign-in service doesn't answer it still can't come back: see marked.
	if err := errors.Join(s.endBrowser(r), s.endPassword(w, r)); err != nil {
		s.log().Warn("the browser's earlier login may go on elsewhere", "error", err)
	}
	http.SetCookie(w, c)
	s.Wake()
	back(t.back, "")
}

// endBrowser signs the browser's session out, with the user's shells and streams:
// before, and again after for one that connected in between.
// An error means that the fort or the provider didn't revoke it.
func (s *Server) endBrowser(r *http.Request) error {
	b := s.Browser.find(s.Browser.fort, r.Header)
	if b == nil {
		return nil
	}
	cookie := r.Header.Get("Cookie")
	s.endUser(&b.owner, cookie)
	err := s.Browser.drop(b)
	s.endUser(&b.owner, cookie)
	return err
}

// isPasswordCookie is true for the cookies of the fort's own sign-in service.
func isPasswordCookie(name string) bool {
	name = strings.TrimPrefix(strings.TrimPrefix(name, hostPrefix), "__Secure-")
	return strings.HasPrefix(name, "better-auth.")
}

func clearPassword(w http.ResponseWriter, name string) {
	http.SetCookie(w, &http.Cookie{Name: name, Path: "/", MaxAge: -1, Secure: strings.HasPrefix(name, "__"), HttpOnly: true, SameSite: http.SameSiteLaxMode})
}

// endPassword ends the browser's session with the fort's own sign-in service, if it has
// one, with the user's shells and streams, and takes its cookies away. An error means that
// the service didn't confirm it.
func (s *Server) endPassword(w http.ResponseWriter, r *http.Request) error {
	a, theirs := s.Browser.CookieAuth, others(r.Header)
	had := false
	for _, c := range r.Cookies() {
		if isPasswordCookie(c.Name) {
			had = true
			clearPassword(w, c.Name)
		}
	}
	if !had {
		return nil
	}
	signIn := a.SignIn(a.fort)
	if signIn == "" { // not found yet, but one gave the browser these cookies
		return domain.ErrUnavailable
	}
	ctx, cancel := context.WithTimeout(r.Context(), revokeLimit)
	defer cancel()
	var owner *domain.Owner
	if who, err := a.Session(ctx, a.fort, theirs); err == nil {
		owner = &who.Owner
	}
	end := func() { s.endUser(owner, r.Header.Get("Cookie")) }
	end()
	defer end()
	return a.verifier.SignOut(ctx, signIn, theirs.Get("Cookie"))
}

// passwordSignIn is the one route of the fort's own sign-in service that signs a browser in
// with a password.
const passwordSignIn = "/v1/sign-in/email"

// isPasswordSession is true for the exact names that the fort's own sign-in service gives
// its session cookie: the second one over HTTPS.
func isPasswordSession(name string) bool {
	return name == domain.PasswordCookie || name == "__Secure-"+domain.PasswordCookie
}

// passwordSwitch waits for the answer to a password sign-in. If that signs the browser in,
// the new login counts from then on, and nothing of an earlier one is left.
type passwordSwitch struct {
	http.ResponseWriter
	switched func(set []*http.Cookie)
}

func (p *passwordSwitch) Unwrap() http.ResponseWriter { return p.ResponseWriter }

func (p *passwordSwitch) WriteHeader(status int) {
	if status/100 == 2 && p.switched != nil {
		set := (&http.Response{Header: p.Header()}).Cookies()
		if slices.ContainsFunc(set, func(c *http.Cookie) bool {
			return isPasswordSession(c.Name) && c.Value != "" && c.MaxAge >= 0 && (c.Expires.IsZero() || c.Expires.After(time.Now()))
		}) {
			p.switched(set)
			p.switched = nil
		}
	}
	p.ResponseWriter.WriteHeader(status)
}

// signInRequest prepares a request to the fort's own sign-in service. Only a password
// sign-in from our own page can change whose login counts. It goes out without any earlier
// credentials, so a session in its answer is a new one. On any other route a browser that
// signed in with OpenID Connect keeps that login, whatever cookies the answer sets, and the
// service doesn't get to see an earlier login of its own.
func (s *Server) signInRequest(w http.ResponseWriter, r *http.Request, fort string, t *domain.ProxyTarget) (http.ResponseWriter, *http.Request) {
	if s.Browser == nil || fort != s.Browser.fort {
		return w, r
	}
	signIn := r.Method == http.MethodPost && t.Path == passwordSignIn && s.ownPage(r)
	if !signIn && !s.Browser.marked(r.Header) {
		return w, r
	}
	bare := r.Clone(r.Context())
	bare.Header.Del("Cookie")
	if !signIn {
		return w, bare
	}
	t.Bearer = "" // outgoing would put the earlier login's back on
	return &passwordSwitch{w, func(set []*http.Cookie) {
		if err := s.endBrowser(r); err != nil {
			s.log().Warn("the browser's earlier login may go on elsewhere", "error", err)
		}
		clearCookie(w, sessionName, r.Header)
		// An earlier password login may be under the other name.
		for _, c := range r.Cookies() {
			if isPasswordCookie(c.Name) && !slices.ContainsFunc(set, func(n *http.Cookie) bool { return n.Name == c.Name }) {
				clearPassword(w, c.Name)
			}
		}
	}}, bare
}

// signOut ends the browser's session, of either kind: here at once, then at the fort and
// the provider. 204 when all did; 200 with upstream_ended false when one of those didn't
// confirm it. Any other status: nothing was ended.
func (s *Server) signOut(w http.ResponseWriter, r *http.Request, _ string) {
	w.Header().Set("Cache-Control", "no-store")
	if !s.ownPage(r) {
		foreign(w)
		return
	}
	browser, password := s.endBrowser(r), s.endPassword(w, r)
	clearCookie(w, attemptName, r.Header)
	if password == nil {
		clearCookie(w, sessionName, r.Header)
	} else if origin, ok := s.pageOrigin(r); ok {
		// That session may live on, so its cookie must not count, should the browser keep
		// it: a cookie of ours that names no session sees to that.
		c, _ := newCookie(sessionName, secureOrigin(origin), markLife)
		http.SetCookie(w, c)
	}
	if err := errors.Join(browser, password); err != nil {
		s.log().Warn("signed out here only", "error", err)
		writeJSON(w, http.StatusOK, map[string]any{"signed_out": true, "upstream_ended": false})
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
