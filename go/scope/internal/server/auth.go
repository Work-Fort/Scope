// SPDX-License-Identifier: Apache-2.0

package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"golang.org/x/sync/singleflight"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/netx"
)

// Auth decides who a request is from and which token it gets. It is what the web
// server (session cookies) and the private host (the stored sign-in) differ in.
// Every method answers for one fort; nothing of one fort is used for another.
type Auth interface {
	// Session is who is signed in to the fort: else domain.ErrSignedOut, or
	// domain.ErrUnavailable when nobody can tell.
	Session(ctx context.Context, fort string, h http.Header) (domain.Caller, error)
	// Token is the caller's own token for the fort's Pylon, or "".
	Token(ctx context.Context, fort string, h http.Header) string
	// ServiceToken is the one for a service of the fort, or "" when it may not
	// get any.
	ServiceToken(ctx context.Context, fort string, s domain.TrackedService, h http.Header) string
	// Refused: a backend answered 401 to a request with token.
	Refused(fort, token string, h http.Header)
	// SignedOut: the caller's session ended. Its tokens are not used again.
	SignedOut(h http.Header)
	// SignIn is the address of the fort's sign-in service, or "".
	SignIn(fort string) string
	// SignInFound: Pylon named the sign-in service.
	SignInFound(fort, url string)

	// Background is a token for finding the fort's services when no request asked
	// for it. It never answers a request, or opens a notification stream.
	Background(ctx context.Context, fort string) string
	// RejectBackground: Pylon refused it.
	RejectBackground(fort, token string)
}

const (
	tokenLifetime = 15 * time.Minute // Passport's
	expiryMargin  = time.Minute
	// recheckAfter: a cached token is only used this long before Passport is
	// asked again, so that a session revoked there ends here too.
	recheckAfter = time.Minute
	maxSessions  = 10_000
)

type cachedToken struct {
	jwt             string
	expiry, checked time.Time
}

func (t cachedToken) fresh(now time.Time) bool {
	return t.jwt != "" && t.expiry.After(now.Add(expiryMargin))
}

// CookieAuth takes the caller's session cookie, which the fort's sign-in service
// (Passport) turns into a token. It serves one fort: cookies and tokens of
// requests for any other go nowhere.
type CookieAuth struct {
	fort       string
	configured bool
	client     *http.Client
	flight     singleflight.Group
	now        func() time.Time

	mu         sync.Mutex
	signIn     string
	sessions   map[[32]byte]cachedToken // by hash of the Cookie header
	background cachedToken
}

// NewCookieAuth: signIn is the configured sign-in service; without one, the one
// Pylon names is used.
func NewCookieAuth(fort, signIn string) *CookieAuth {
	return &CookieAuth{fort: fort, signIn: signIn, configured: signIn != "", client: netx.Client(15 * time.Second),
		sessions: map[[32]byte]cachedToken{}, now: time.Now}
}

func (a *CookieAuth) SignIn(fort string) string {
	if fort != a.fort {
		return ""
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.signIn
}

func (a *CookieAuth) SignInFound(fort, url string) {
	if fort == a.fort && !a.configured && url != "" {
		a.mu.Lock()
		a.signIn = url
		a.mu.Unlock()
	}
}

// ask calls the sign-in service with the caller's cookie. status 0: no answer.
func (a *CookieAuth) ask(ctx context.Context, path, cookie string, out any) (status int) {
	base := a.SignIn(a.fort)
	if base == "" || cookie == "" {
		return 0
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+path, nil)
	if err != nil {
		return 0
	}
	req.Header.Set("Cookie", cookie)
	resp, err := a.client.Do(req)
	if err != nil {
		slog.Warn("sign-in service unreachable", "error", err)
		return 0
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 == 2 && json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(out) != nil {
		return 0
	}
	return resp.StatusCode
}

func (a *CookieAuth) Session(ctx context.Context, fort string, h http.Header) (domain.Caller, error) {
	cookie := h.Get("Cookie")
	if fort != a.fort || cookie == "" {
		return domain.Caller{}, domain.ErrSignedOut
	}
	var who struct {
		Session json.RawMessage `json:"session"`
		User    struct {
			ID   string `json:"id"`
			Role string `json:"role"`
		} `json:"user"`
	}
	// A revoked session must not live on in its signed cache cookie.
	status := a.ask(ctx, "/v1/get-session?disableCookieCache=true", cookie, &who)
	refused := status == http.StatusUnauthorized || status == http.StatusForbidden
	if status/100 != 2 && !refused {
		return domain.Caller{}, domain.ErrUnavailable
	}
	owner, ok := domain.UserOwner(who.User.ID, fort)
	if refused || !ok || !bytes.HasPrefix(who.Session, []byte("{")) {
		a.forget(cookie) // signed out or revoked: its token ends now
		return domain.Caller{}, domain.ErrSignedOut
	}
	if who.User.Role == "" {
		who.User.Role = "user"
	}
	return domain.Caller{Owner: owner, Role: who.User.Role}, nil
}

func (a *CookieAuth) SignedOut(h http.Header) { a.forget(h.Get("Cookie")) }

func (a *CookieAuth) Token(ctx context.Context, fort string, h http.Header) string {
	cookie := h.Get("Cookie")
	if fort != a.fort || cookie == "" {
		return ""
	}
	key := sha256.Sum256([]byte(cookie)) // the raw cookie is not kept
	now := a.now()
	a.mu.Lock()
	t := a.sessions[key]
	if t.fresh(now) && now.Sub(t.checked) < recheckAfter {
		a.offerBackground(t, now)
		a.mu.Unlock()
		return t.jwt
	}
	a.mu.Unlock()
	// A page starts with many requests at once: one exchange answers them all,
	// also when the first caller leaves.
	done := a.flight.DoChan(string(key[:]), func() (any, error) {
		return a.exchange(context.WithoutCancel(ctx), key, cookie), nil
	})
	select {
	case r := <-done:
		return r.Val.(string)
	case <-ctx.Done():
		return ""
	}
}

func (a *CookieAuth) exchange(ctx context.Context, key [32]byte, cookie string) string {
	var answer struct {
		Token string `json:"token"`
	}
	status := a.ask(ctx, "/v1/token", cookie, &answer)
	now := a.now()
	a.mu.Lock()
	defer a.mu.Unlock()
	if status/100 == 2 && answer.Token != "" {
		t := cachedToken{answer.Token, now.Add(tokenLifetime), now}
		a.insert(key, t, now)
		return t.jwt
	}
	if status != 0 {
		slog.Warn("token exchange failed", "status", status)
	}
	old := a.sessions[key]
	if status == 0 || status >= 500 {
		if old.fresh(now) { // unreachable says nothing about the session
			return old.jwt
		}
		return ""
	}
	a.drop(key, old)
	return ""
}

func (a *CookieAuth) insert(key [32]byte, t cachedToken, now time.Time) {
	for k, old := range a.sessions {
		if !old.fresh(now) {
			delete(a.sessions, k)
		}
	}
	if _, known := a.sessions[key]; !known && len(a.sessions) >= maxSessions {
		var oldest [32]byte
		var at time.Time
		for k, old := range a.sessions {
			if at.IsZero() || old.expiry.Before(at) {
				oldest, at = k, old.expiry
			}
		}
		delete(a.sessions, oldest)
	}
	// The same session's newer token takes over in the background too.
	if old := a.sessions[key]; old.jwt != "" && old.jwt == a.background.jwt {
		a.background = t
	}
	a.sessions[key] = t
	a.offerBackground(t, now)
}

func (a *CookieAuth) offerBackground(t cachedToken, now time.Time) {
	if !a.background.fresh(now) {
		a.background = t
	}
}

// drop ends a session's token. If background work used it, another session's takes
// over, so that discovery goes on for everybody else.
func (a *CookieAuth) drop(key [32]byte, t cachedToken) {
	delete(a.sessions, key)
	if t.jwt == "" || a.background.jwt != t.jwt {
		return
	}
	a.background = cachedToken{}
	for _, other := range a.sessions {
		if other.fresh(a.now()) && other.expiry.After(a.background.expiry) {
			a.background = other
		}
	}
}

func (a *CookieAuth) forget(cookie string) {
	key := sha256.Sum256([]byte(cookie))
	a.mu.Lock()
	defer a.mu.Unlock()
	a.drop(key, a.sessions[key])
}

func (a *CookieAuth) ServiceToken(ctx context.Context, fort string, s domain.TrackedService, h http.Header) string {
	if !s.MayGetUserToken() {
		return ""
	}
	return a.Token(ctx, fort, h)
}

// Refused makes the next request ask Passport again, instead of repeating a
// token that a service no longer takes.
func (a *CookieAuth) Refused(fort, token string, h http.Header) {
	if fort != a.fort || token == "" {
		return
	}
	key := sha256.Sum256([]byte(h.Get("Cookie")))
	a.mu.Lock()
	defer a.mu.Unlock()
	// At most every few seconds: a service may refuse a good token for good.
	if t, ok := a.sessions[key]; ok && t.jwt == token && a.now().Sub(t.checked) > 5*time.Second {
		t.checked = time.Time{}
		a.sessions[key] = t
	}
}

func (a *CookieAuth) Background(_ context.Context, fort string) string {
	if fort != a.fort {
		return ""
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.background.jwt
}

func (a *CookieAuth) RejectBackground(fort, token string) {
	if fort != a.fort || token == "" {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.background.jwt == token {
		a.background = cachedToken{}
	}
	for k, t := range a.sessions { // so that session exchanges a new one
		if t.jwt == token {
			delete(a.sessions, k)
		}
	}
}
