// SPDX-License-Identifier: Apache-2.0

package server

import (
	"cmp"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

const (
	// A browser session ends after sessionIdle without a request, and at sessionLife
	// in any case.
	sessionIdle = 24 * time.Hour
	sessionLife = 7 * 24 * time.Hour
	attemptLife = 10 * time.Minute
	// markLife: the cookie outlives its session, see marked. Browsers keep none longer.
	markLife    = 400 * 24 * time.Hour
	maxAttempts = 10_000

	tokenMargin  = 2 * time.Minute
	revokeLimit  = 5 * time.Second
	checkLimit   = 5 * time.Second
	refusedPause = time.Minute
	// retryPause: a provider that doesn't answer must not hold up every request.
	retryPause = 10 * time.Second

	sessionName = domain.SessionCookie
	attemptName = domain.SignInCookie
	hostPrefix  = domain.HostPrefix
)

// BrowserAuth signs browsers in to one fort with OpenID Connect. The tokens stay in
// this process; a browser gets a random session ID in a cookie that scripts can't
// read.
//
// A browser is signed in this way or with the fort's own sign-in service (email and
// password, CookieAuth), never both: once it has our cookie, that alone counts, also after
// its session ended. Only a new sign-in with a password changes that.
type BrowserAuth struct {
	*CookieAuth // never call its Auth methods with our cookies: see password
	identity    IdentityProvider
	now         func() time.Time
	// secure: the page is on https, so that cookies without the prefix aren't ours.
	secure bool
	logger *slog.Logger // the server's

	mu       sync.Mutex
	attempts map[[32]byte]attempt // by hash of the cookie
	browsers map[[32]byte]*browserSession
}

// attempt is one sign-in between the button and the provider's answer.
type attempt struct {
	login   domain.Login
	origin  string // of the page that began it
	back    string // the path to return to
	expires time.Time
}

// browserSession is one signed-in browser.
type browserSession struct {
	key     [32]byte
	owner   domain.Owner
	subject string
	login   domain.Login // without the attempt's secrets
	created time.Time
	ctx     context.Context // ends with the session
	end     context.CancelFunc

	busy sync.Mutex // held while the provider or Sharkfin is asked

	// Guarded by BrowserAuth.mu.
	used, checked, refreshed time.Time
	tried                    time.Time     // when the provider last didn't answer
	stale                    bool          // a backend refused the token
	tokens                   domain.Tokens // checked: they are the user's
	unused                   []string      // refresh tokens that came but were not taken
	sharkfin                 domain.SharkfinSession
	sharkfinURL              string
	role                     string
}

// NewBrowserAuth adds OpenID Connect to a, for the same fort.
func NewBrowserAuth(a *CookieAuth, identity IdentityProvider) *BrowserAuth {
	return &BrowserAuth{CookieAuth: a, identity: identity, now: time.Now,
		attempts: map[[32]byte]attempt{}, browsers: map[[32]byte]*browserSession{}}
}

func (a *BrowserAuth) log() *slog.Logger { return cmp.Or(a.logger, slog.Default()) }

func secureOrigin(origin string) bool { return strings.HasPrefix(origin, "https://") }

func cookieName(name string, secure bool) string {
	if secure {
		return hostPrefix + name
	}
	return name
}

// newCookie is a cookie with a new random value, and the key it is known by here.
func newCookie(name string, secure bool, life time.Duration) (*http.Cookie, [32]byte) {
	b := make([]byte, 32)
	rand.Read(b) // never fails (crypto/rand)
	c := &http.Cookie{Name: cookieName(name, secure), Value: base64.RawURLEncoding.EncodeToString(b), Path: "/",
		MaxAge: int(life / time.Second), Secure: secure, HttpOnly: true, SameSite: http.SameSiteLaxMode}
	return c, cookieKey(c)
}

// cookieKey also hashes the name: a session of an HTTPS page doesn't count in the
// cookie that anyone may set.
func cookieKey(c *http.Cookie) [32]byte { return sha256.Sum256([]byte(c.Name + "=" + c.Value)) }

func clearCookie(w http.ResponseWriter, name string, h http.Header) {
	for _, c := range ourCookies(h, name) {
		http.SetCookie(w, &http.Cookie{Name: c.Name, Path: "/", MaxAge: -1, Secure: strings.HasPrefix(c.Name, hostPrefix), HttpOnly: true, SameSite: http.SameSiteLaxMode})
	}
}

func ourCookies(h http.Header, name string) (out []*http.Cookie) {
	for _, c := range (&http.Request{Header: h}).Cookies() {
		if c.Name == name || c.Name == hostPrefix+name {
			out = append(out, c)
		}
	}
	return out
}

// marked is true for a browser that signed in with OpenID Connect, whether or not the
// session still lives. A password session from before must not take over when it ends.
func (a *BrowserAuth) marked(h http.Header) bool {
	return slices.ContainsFunc(ourCookies(h, sessionName), func(c *http.Cookie) bool {
		return !a.secure || strings.HasPrefix(c.Name, hostPrefix)
	})
}

// password is what CookieAuth gets to see of h: nothing in a marked browser.
func (a *BrowserAuth) password(h http.Header) http.Header {
	if a.marked(h) {
		return http.Header{}
	}
	return others(h)
}

// others is h's Cookie header without ours: nobody else gets to see those.
func others(h http.Header) http.Header {
	var keep []string
	for _, line := range h.Values("Cookie") {
		for _, c := range strings.Split(line, ";") {
			name, _, _ := strings.Cut(strings.TrimSpace(c), "=")
			if name = strings.TrimPrefix(name, hostPrefix); name != "" && name != sessionName && name != attemptName {
				keep = append(keep, strings.TrimSpace(c))
			}
		}
	}
	if len(keep) == 0 {
		return http.Header{}
	}
	return http.Header{"Cookie": {strings.Join(keep, "; ")}}
}

// begin prepares a sign-in from the page at origin and returns the provider's page,
// with the cookie that ties the attempt to this browser.
func (a *BrowserAuth) begin(ctx context.Context, fortURL, origin, back string) (authURL string, c *http.Cookie, err error) {
	l, err := a.identity.BeginBrowser(ctx, fortURL, origin+callbackPath)
	if err != nil {
		return "", nil, err
	}
	c, key := newCookie(attemptName, secureOrigin(origin), attemptLife)
	now := a.now()
	a.mu.Lock()
	defer a.mu.Unlock()
	var oldest [32]byte
	var at time.Time
	for k, old := range a.attempts {
		if !old.expires.After(now) {
			delete(a.attempts, k)
		} else if at.IsZero() || old.expires.Before(at) {
			oldest, at = k, old.expires
		}
	}
	if len(a.attempts) >= maxAttempts {
		delete(a.attempts, oldest)
	}
	a.attempts[key] = attempt{login: l, origin: origin, back: back, expires: now.Add(attemptLife)}
	return l.AuthURL, c, nil
}

// take returns the browser's attempt and forgets it: one counts once, whatever comes
// of it. ok only if state is the attempt's.
func (a *BrowserAuth) take(h http.Header, state string) (t attempt, ok bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, c := range ourCookies(h, attemptName) {
		key := cookieKey(c)
		found, known := a.attempts[key]
		if !known {
			continue
		}
		delete(a.attempts, key)
		t = found
		if ok = found.expires.After(a.now()) && found.login.State != "" &&
			subtle.ConstantTimeCompare([]byte(found.login.State), []byte(state)) == 1; ok {
			return t, true
		}
	}
	return t, false
}

// complete turns the code of attempt t into a session of this browser.
func (a *BrowserAuth) complete(ctx context.Context, fortURL string, t attempt, code string) (*http.Cookie, error) {
	tokens, err := a.identity.Exchange(ctx, t.login, code, "")
	if err != nil {
		return nil, err
	}
	b := &browserSession{login: t.login, tokens: tokens}
	b.login.State, b.login.Verifier, b.login.Nonce, b.login.AuthURL = "", "", "", ""
	keep := false
	defer func() {
		if !keep {
			a.revoke(b)
		}
	}()
	if b.subject, err = a.identity.Subject(t.login, tokens.IDToken, true); err != nil {
		return nil, err
	}
	owner, ok := domain.OIDCOwner(t.login.Issuer, b.subject, a.fort)
	if !ok {
		return nil, domain.ErrSignedOut
	}
	b.owner = owner
	services, err := a.identity.Services(ctx, fortURL, tokens)
	if err != nil {
		return nil, err
	}
	for _, svc := range services {
		if svc.Name == domain.SharkfinService && !svc.Hosted() && svc.BaseURL != "" {
			base := strings.TrimRight(svc.BaseURL, "/")
			s, err := a.identity.NewSession(ctx, base, tokens)
			if err != nil {
				return nil, err
			}
			b.setSharkfin(base, s)
			break
		}
	}
	c, key := newCookie(sessionName, secureOrigin(t.origin), markLife)
	now := a.now()
	b.key, b.created, b.used, b.checked, b.refreshed = key, now, now, now, now
	b.ctx, b.end = context.WithCancel(context.Background())
	var gone []*browserSession
	a.mu.Lock()
	var oldest *browserSession
	for _, old := range a.browsers {
		if a.over(old, now) {
			gone = append(gone, old)
		} else if oldest == nil || old.used.Before(oldest.used) {
			oldest = old
		}
	}
	if len(a.browsers)-len(gone) >= maxSessions {
		gone = append(gone, oldest)
	}
	a.browsers[key] = b
	a.mu.Unlock()
	keep = true
	for _, old := range gone {
		go a.drop(old)
	}
	return c, nil
}

func (b *browserSession) setSharkfin(base string, s domain.SharkfinSession) {
	b.sharkfin, b.sharkfinURL = s, base
	var who struct{ Role string }
	json.Unmarshal([]byte(s.Identity), &who) // no role when unreadable
	b.role = who.Role
}

// over: guarded by a.mu.
func (a *BrowserAuth) over(b *browserSession, now time.Time) bool {
	return now.Sub(b.used) >= sessionIdle || now.Sub(b.created) >= sessionLife
}

// end makes a session unusable here, at once. It is true for the one caller who then
// has to revoke it.
func (a *BrowserAuth) end(b *browserSession) bool {
	a.mu.Lock()
	known := a.browsers[b.key] == b
	if known {
		delete(a.browsers, b.key)
	}
	a.mu.Unlock()
	b.end()
	return known
}

// drop ends a session here at once, then at the fort and the provider. An error is
// theirs: here it is over either way.
func (a *BrowserAuth) drop(b *browserSession) error {
	if !a.end(b) {
		return nil // someone else revokes it
	}
	b.busy.Lock() // a refresh that was under way may have brought newer tokens
	defer b.busy.Unlock()
	return a.revoke(b)
}

func (a *BrowserAuth) revoke(b *browserSession) error {
	a.mu.Lock()
	login, refresh, sharkfin, base := b.login, append([]string{b.tokens.RefreshToken}, b.unused...), b.sharkfin.Token, b.sharkfinURL
	a.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), revokeLimit)
	defer cancel()
	errs := make([]error, len(refresh)+1)
	var wg sync.WaitGroup
	if sharkfin != "" {
		wg.Go(func() {
			if errs[0] = a.identity.RevokeSession(ctx, base, sharkfin); errs[0] != nil {
				a.log().Warn("session not revoked at the server", "error", errs[0])
			}
		})
	}
	for i, token := range refresh {
		wg.Go(func() {
			if errs[i+1] = a.identity.Revoke(ctx, login, token); errs[i+1] != nil {
				a.log().Warn("refresh token not revoked", "error", errs[i+1])
			}
		})
	}
	wg.Wait()
	return errors.Join(errs...)
}

// find is the request's session, if this fort has it.
func (a *BrowserAuth) find(fort string, h http.Header) *browserSession {
	if fort != a.fort {
		return nil
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, c := range ourCookies(h, sessionName) {
		if b := a.browsers[cookieKey(c)]; b != nil {
			return b
		}
	}
	return nil
}

// live returns the session's token while the session is good: domain.ErrSignedOut once
// it has ended, domain.ErrUnavailable when its token has expired and the provider can't
// be asked for another.
func (a *BrowserAuth) live(ctx context.Context, b *browserSession) (string, error) {
	token, due, over := a.look(b)
	if over {
		a.drop(b)
		return "", domain.ErrSignedOut
	}
	if !due {
		return token, nil
	}
	// It goes on when the caller leaves: the old refresh token may already be used up.
	ended := false
	err := func() error {
		b.busy.Lock()
		defer b.busy.Unlock()
		if _, due, over = a.look(b); over || !due {
			return nil // another request did it
		}
		err := a.renew(b)
		if err == nil {
			err = a.checkSharkfin(b)
		}
		if errors.Is(err, domain.ErrSignedOut) {
			ended = a.end(b) // before those who wait for busy look again
		}
		return err
	}()
	if ended {
		b.busy.Lock()
		defer b.busy.Unlock()
		a.revoke(b)
	}
	if err != nil {
		return "", err
	}
	if token, _, over = a.look(b); over {
		return "", domain.ErrSignedOut
	}
	return token, nil
}

// look: due when the provider or Sharkfin has to be asked, over when the session ended
// or has to.
func (a *BrowserAuth) look(b *browserSession) (token string, due, over bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	now := a.now()
	if a.browsers[b.key] != b || a.over(b, now) {
		return "", false, true
	}
	b.used = now
	return b.tokens.Preferred(), b.stale || now.Sub(b.checked) >= recheckAfter || a.identity.ExpiresWithin(b.tokens.Preferred(), tokenMargin), false
}

// renew refreshes the token when it is about to expire or was refused. Until the new one
// has been checked nobody else gets to see it. b.busy is held.
func (a *BrowserAuth) renew(b *browserSession) error {
	a.mu.Lock()
	old, stale, waiting := b.tokens, b.stale, a.now().Sub(b.tried) < retryPause
	a.mu.Unlock()
	if !stale && !a.identity.ExpiresWithin(old.Preferred(), tokenMargin) {
		return nil
	}
	expired := a.identity.ExpiresWithin(old.Preferred(), 0)
	if old.RefreshToken == "" {
		a.mu.Lock()
		b.stale = false
		a.mu.Unlock()
		if expired {
			return domain.ErrSignedOut
		}
		return nil
	}
	if waiting {
		if expired {
			return domain.ErrUnavailable
		}
		return nil
	}
	t, refused, err := a.identity.RefreshBrowser(b.ctx, b.login, old.RefreshToken)
	if err != nil {
		a.log().Warn("browser session not refreshed", "error", err)
		a.mu.Lock()
		b.tried = a.now()
		a.mu.Unlock()
		switch {
		case refused:
			return domain.ErrSignedOut // revoked, or its user was
		case expired:
			return domain.ErrUnavailable
		}
		return nil
	}
	good := true
	if t.IDToken != "" {
		sub, err := a.identity.Subject(b.login, t.IDToken, false)
		if good = err == nil && sub == b.subject; !good {
			a.log().Warn("browser session ended: the refreshed token is not its user's", "error", err)
		}
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	if !good || a.browsers[b.key] != b { // signed out meanwhile
		if t.RefreshToken != "" {
			b.unused = append(b.unused, t.RefreshToken)
		}
		return domain.ErrSignedOut
	}
	if t.RefreshToken == "" {
		t.RefreshToken = old.RefreshToken
	}
	b.tokens, b.stale, b.refreshed = t, false, a.now()
	return nil
}

// checkSharkfin notices a session that was revoked at the fort. While Sharkfin doesn't
// answer the session goes on: every service checks the token for itself. b.busy is held.
func (a *BrowserAuth) checkSharkfin(b *browserSession) error {
	a.mu.Lock()
	due := a.now().Sub(b.checked) >= recheckAfter
	if due {
		b.checked = a.now()
	}
	s, base := b.sharkfin, b.sharkfinURL
	a.mu.Unlock()
	if !due || s.Token == "" || a.sharkfinOver(s) {
		return nil // ServiceToken makes a new one
	}
	ctx, cancel := context.WithTimeout(b.ctx, checkLimit)
	defer cancel()
	now, valid, err := a.identity.CheckSession(ctx, base, s.Token)
	if err != nil {
		a.log().Warn("browser session not checked", "error", err)
		return nil
	}
	if !valid {
		return domain.ErrSignedOut
	}
	if now.ExpiresAt == "" {
		now.ExpiresAt = s.ExpiresAt
	}
	if now.Identity == "" {
		now.Identity = s.Identity
	}
	a.mu.Lock()
	b.setSharkfin(base, now)
	a.mu.Unlock()
	return nil
}

func (a *BrowserAuth) sharkfinOver(s domain.SharkfinSession) bool {
	t, err := time.Parse(time.RFC3339Nano, s.ExpiresAt)
	return err == nil && !t.After(a.now())
}

// sharkfinToken is the session's own token for Sharkfin at base, made anew when that
// one expired or Sharkfin has moved.
func (a *BrowserAuth) sharkfinToken(b *browserSession, base string) string {
	have := func() string {
		a.mu.Lock()
		defer a.mu.Unlock()
		if a.browsers[b.key] != b || b.sharkfinURL != base || a.sharkfinOver(b.sharkfin) {
			return ""
		}
		return b.sharkfin.Token
	}
	if t := have(); t != "" {
		return t
	}
	b.busy.Lock()
	defer b.busy.Unlock()
	if t := have(); t != "" || b.ctx.Err() != nil {
		return t
	}
	a.mu.Lock()
	tokens := b.tokens
	a.mu.Unlock()
	s, err := a.identity.NewSession(b.ctx, base, tokens)
	if err != nil {
		a.log().Warn("no Sharkfin session", "error", err)
		return ""
	}
	a.mu.Lock()
	b.setSharkfin(base, s) // also when signed out meanwhile: that revokes it
	a.mu.Unlock()
	return have()
}

func (a *BrowserAuth) Session(ctx context.Context, fort string, h http.Header) (domain.Caller, error) {
	b := a.find(fort, h)
	if b == nil {
		return a.CookieAuth.Session(ctx, fort, a.password(h))
	}
	if _, err := a.live(ctx, b); err != nil {
		return domain.Caller{}, err
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	role := b.role
	if role == "" {
		role = "user"
	}
	return domain.Caller{Owner: b.owner, Role: role}, nil
}

func (a *BrowserAuth) Token(ctx context.Context, fort string, h http.Header) string {
	b := a.find(fort, h)
	if b == nil {
		return a.CookieAuth.Token(ctx, fort, a.password(h))
	}
	token, _ := a.live(ctx, b)
	return token
}

func (a *BrowserAuth) ServiceToken(ctx context.Context, fort string, s domain.TrackedService, h http.Header) string {
	if !s.MayGetUserToken() {
		return ""
	}
	b := a.find(fort, h)
	if b == nil {
		return a.CookieAuth.Token(ctx, fort, a.password(h))
	}
	token, err := a.live(ctx, b)
	if err == nil && s.Name == domain.SharkfinService {
		return a.sharkfinToken(b, strings.TrimRight(s.BaseURL, "/"))
	}
	return token
}

// Refused has the session checked, or its token refreshed, at the next request. Not
// all the time: a service may refuse a good token for good.
func (a *BrowserAuth) Refused(fort, token string, h http.Header) {
	b := a.find(fort, h)
	if b == nil {
		a.CookieAuth.Refused(fort, token, a.password(h))
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	switch now := a.now(); {
	case token == "":
	case token == b.sharkfin.Token && now.Sub(b.checked) > 5*time.Second:
		b.checked = time.Time{}
	case token == b.tokens.Preferred() && now.Sub(b.refreshed) > refusedPause:
		b.stale = true
	}
}

// SignedOut leaves our sessions alone. It also comes for the other browsers of a user
// who signed out in one; endBrowser and live end those that are over.
func (a *BrowserAuth) SignedOut(h http.Header) { a.CookieAuth.SignedOut(others(h)) }

// Background is the token of the session that was used last.
func (a *BrowserAuth) Background(ctx context.Context, fort string) string {
	if fort != a.fort {
		return ""
	}
	a.mu.Lock()
	var last *browserSession
	for _, b := range a.browsers {
		if !b.stale && !a.over(b, a.now()) && !a.identity.ExpiresWithin(b.tokens.Preferred(), 0) && (last == nil || b.used.After(last.used)) {
			last = b
		}
	}
	token := ""
	if last != nil { // not live: background work must not keep a session from ending
		token = last.tokens.Preferred()
	}
	a.mu.Unlock()
	if token != "" {
		return token
	}
	return a.CookieAuth.Background(ctx, fort)
}

func (a *BrowserAuth) RejectBackground(fort, token string) {
	if fort != a.fort || token == "" {
		return
	}
	a.mu.Lock()
	for _, b := range a.browsers {
		if b.tokens.Preferred() == token {
			b.stale = true
		}
	}
	a.mu.Unlock()
	a.CookieAuth.RejectBackground(fort, token)
}
