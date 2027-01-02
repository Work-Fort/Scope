// SPDX-License-Identifier: Apache-2.0

// Package account is the user's sign-in on this machine: the desktop and mobile
// apps keep it in the store, per fort. It is the server's Auth there.
package account

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

const (
	loginDeadline = 25 * time.Second
	listenFor     = 5 * time.Minute
	refreshMargin = 2 * time.Minute
	revokeLimit   = 5 * time.Second
)

// Account signs the user in to forts.
type Account struct {
	store    domain.Store
	identity IdentityProvider
	// Changed is called after a fort's sign-in changed, never with a lock of refreshing
	// held: the server asks for tokens under locks of its own.
	Changed func(fort string)
	// Secret returns the client secret of a confidential client by issuer (the
	// single host version), or "".
	Secret func(issuer string) string

	refreshing sync.Map // fort -> *sync.Mutex: writes of its stored sign-in

	mu      sync.Mutex
	pending map[string]domain.Login
	held    map[string]*domain.OIDCSession // fort -> sign-in that waits for the user: see OtherAccount
	stale   map[string]string              // fort -> OIDC token a backend refused
	spent   map[string]string              // fort -> refresh token the provider refused
	// refresh stops the refresh that a fort has now. One that is leaving gets no new one:
	// signing out must not wait for a fort that doesn't answer.
	refresh  map[string]context.CancelFunc
	leaving  map[string]int
	callback *http.Server
}

func New(store domain.Store, identity IdentityProvider) *Account {
	return &Account{store: store, identity: identity, Changed: func(string) {}, Secret: func(string) string { return "" },
		pending: map[string]domain.Login{}, held: map[string]*domain.OIDCSession{}, stale: map[string]string{}, spent: map[string]string{},
		refresh: map[string]context.CancelFunc{}, leaving: map[string]int{}}
}

// lock keeps others from writing a fort's stored sign-in until unlock is called. Each
// fort has a lock of its own: one that doesn't answer must not hold up another.
func (a *Account) lock(fort string) (unlock func()) {
	m, _ := a.refreshing.LoadOrStore(fort, new(sync.Mutex))
	m.(*sync.Mutex).Lock()
	return m.(*sync.Mutex).Unlock
}

// leave is lock for a sign-out.
func (a *Account) leave(fort string) func() {
	a.mu.Lock()
	a.leaving[fort]++
	if stop := a.refresh[fort]; stop != nil {
		stop()
	}
	a.mu.Unlock()
	unlock := a.lock(fort)
	return func() {
		a.mu.Lock()
		if a.leaving[fort]--; a.leaving[fort] == 0 {
			delete(a.leaving, fort)
		}
		a.mu.Unlock()
		unlock()
	}
}

// StartLogin looks the fort up and returns the page to open in the system's
// browser. For an http://127.0.0.1 redirect it listens first, and gives the
// callback with the right state to onCallback, once. allowHTTP: see IdentityProvider.
func (a *Account) StartLogin(ctx context.Context, fort, fortURL, redirect string, allowHTTP bool, onCallback func(callback string)) (authURL, state string, err error) {
	ctx, cancel := context.WithTimeout(ctx, loginDeadline)
	defer cancel()
	if fort == "" {
		return "", "", errors.New("missing fort")
	}
	l, err := a.identity.Begin(ctx, fortURL, strings.TrimSpace(redirect), allowHTTP)
	if err != nil {
		return "", "", err
	}
	if err := a.listen(l.RedirectURI, l.State, onCallback); err != nil {
		return "", "", err
	}
	a.CancelHeld(ctx, fort)
	a.mu.Lock()
	a.pending[fort] = l
	a.mu.Unlock()
	return l.AuthURL, l.State, nil
}

// CancelLogin stops waiting for the browser.
func (a *Account) CancelLogin() {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.callback != nil {
		a.callback.Close()
		a.callback = nil
	}
}

func (a *Account) listen(redirect, state string, onCallback func(string)) error {
	u, err := url.Parse(redirect)
	if err != nil || u.Scheme == "" {
		return errors.New("invalid redirect_uri")
	}
	if redirect == "workfort://auth/callback" {
		return nil // comes from the system
	}
	if u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" {
		return errors.New("redirect_uri must be http://127.0.0.1:<port> or workfort://auth/callback")
	}
	a.CancelLogin()
	ln, err := net.Listen("tcp", u.Host)
	if err != nil {
		return fmt.Errorf("can't listen for the sign-in: %w", err)
	}
	var once sync.Once
	srv := &http.Server{ReadHeaderTimeout: 2 * time.Second, MaxHeaderBytes: 8 << 10}
	srv.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method != http.MethodGet || r.URL.Path != u.Path || r.Host != u.Host:
			page(w, http.StatusNotFound, "Not found")
		case r.URL.Query().Get("state") != state:
			page(w, http.StatusBadRequest, "This sign-in response does not match the current request. Start sign-in again from WorkFort.")
		default:
			page(w, http.StatusOK, "You can close this tab and return to WorkFort.")
			once.Do(func() {
				callback := "http://" + u.Host + r.URL.RequestURI()
				go func() {
					ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
					defer cancel()
					srv.Shutdown(ctx)
					if onCallback != nil {
						onCallback(callback)
					}
				}()
			})
		}
	})
	a.mu.Lock()
	a.callback = srv
	a.mu.Unlock()
	time.AfterFunc(listenFor, func() { srv.Close() })
	go srv.Serve(ln)
	return nil
}

func page(w http.ResponseWriter, status int, text string) {
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer") // the address holds the code
	w.WriteHeader(status)
	fmt.Fprintf(w, `<!doctype html><meta charset="utf-8"><title>WorkFort</title><p>%s</p>`, text)
}

// CompleteLogin turns a callback into a stored session. An attempt counts once,
// also when it fails. A *domain.OtherAccount is no failure: the sign-in waits for
// FinishLogin or CancelHeld, and until then the earlier one counts.
func (a *Account) CompleteLogin(ctx context.Context, fort, callback string) (*domain.OIDCSession, error) {
	a.mu.Lock()
	l, ok := a.pending[fort]
	delete(a.pending, fort)
	a.mu.Unlock()
	if !ok {
		return nil, errors.New("No pending OIDC login for this fort. Please start sign-in again.")
	}
	code, err := a.identity.Code(l, callback)
	if err != nil {
		return nil, err
	}
	tokens, err := a.identity.Exchange(ctx, l, code, a.Secret(l.IssuerURL))
	if err != nil {
		return nil, err
	}
	pylon := l.ServerURL
	services, err := a.identity.Services(ctx, pylon, tokens)
	if err != nil {
		return nil, err
	}
	s := domain.OIDCSession{
		FortName: fort, ServerURL: pylon, IssuerURL: l.IssuerURL, ClientID: l.ClientID, RedirectURI: l.RedirectURI,
		PylonURL: pylon, OIDCToken: tokens.Preferred(), OIDCRefreshToken: tokens.RefreshToken, SessionToken: tokens.Preferred(),
	}
	for _, svc := range services {
		// It gets the user's tokens, so never one hosted by a project.
		if svc.Name != domain.SharkfinService || svc.Hosted() || svc.BaseURL == "" {
			continue
		}
		base := strings.TrimRight(svc.BaseURL, "/")
		sf, err := a.identity.NewSession(ctx, base, tokens)
		if err != nil {
			return nil, err
		}
		s.ServerURL, s.SessionToken, s.ExpiresAt, s.IdentityJSON = base, sf.Token, sf.ExpiresAt, sf.Identity
		break
	}
	s.OwnerSub = ownerSub(&s)
	return a.finish(ctx, &s, 0)
}

// FinishLogin stores the sign-in that CompleteLogin held up, and deletes the other
// account's items: discard at most, which is how many the user was told of.
func (a *Account) FinishLogin(ctx context.Context, fort string, discard int) (*domain.OIDCSession, error) {
	a.mu.Lock()
	s := a.held[fort]
	delete(a.held, fort)
	a.mu.Unlock()
	if s == nil {
		return nil, errors.New("this sign-in has ended; sign in again")
	}
	return a.finish(ctx, s, discard)
}

// CancelHeld drops the sign-in that waits for the user, and ends its session.
func (a *Account) CancelHeld(ctx context.Context, fort string) {
	a.mu.Lock()
	s := a.held[fort]
	delete(a.held, fort)
	a.mu.Unlock()
	if s != nil {
		go a.revoke(context.WithoutCancel(ctx), s)
	}
}

func (a *Account) finish(ctx context.Context, s *domain.OIDCSession, discard int) (*domain.OIDCSession, error) {
	fort := s.FortName
	waiting, err := a.replace(ctx, s, discard)
	if err != nil {
		return nil, err
	}
	if waiting > 0 {
		a.CancelHeld(ctx, fort)
		a.mu.Lock()
		a.held[fort] = s
		a.mu.Unlock()
		return nil, &domain.OtherAccount{Waiting: waiting}
	}
	a.mu.Lock()
	delete(a.stale, fort)
	delete(a.spent, fort)
	a.mu.Unlock()
	a.Changed(fort)
	return s, nil
}

func (a *Account) replace(ctx context.Context, s *domain.OIDCSession, discard int) (waiting int, err error) {
	defer a.lock(s.FortName)()
	if old, err := a.store.OIDCSession(ctx, s.FortName); err == nil && old != nil && old.ServerURL == s.ServerURL {
		s.LastNotificationID = old.LastNotificationID
	}
	return a.store.SignIn(ctx, *s, discard)
}

// Stored is the fort's stored sign-in, or nil.
func (a *Account) Stored(ctx context.Context, fort string) *domain.OIDCSession {
	s, err := a.store.OIDCSession(ctx, fort)
	if err != nil {
		slog.Error("sign-in not read", "error", err)
		return nil
	}
	return s
}

// CheckSession asks Sharkfin whether the session still counts, and forgets its
// token when it was revoked or has expired. An error means nobody knows.
func (a *Account) CheckSession(ctx context.Context, fort string) (*domain.OIDCSession, bool, error) {
	s, err := a.store.OIDCSession(ctx, fort)
	if err != nil || s == nil || s.SessionToken == "" {
		return s, false, err
	}
	now, valid, err := a.identity.CheckSession(ctx, s.ServerURL, s.SessionToken)
	if err != nil {
		return s, false, err
	}
	cur, err := a.checked(ctx, *s, now, valid)
	if !valid {
		a.Changed(fort)
	}
	return cur, valid, err
}

// checked stores what a check of old found out. It reads the session again: a
// refresh may have stored newer tokens meanwhile.
func (a *Account) checked(ctx context.Context, old domain.OIDCSession, now domain.SharkfinSession, valid bool) (*domain.OIDCSession, error) {
	defer a.lock(old.FortName)()
	cur, err := a.store.OIDCSession(ctx, old.FortName)
	if err != nil || cur == nil || cur.SessionToken != old.SessionToken {
		return cur, err
	}
	cur.OwnerSub = ownerSub(cur) // while the identity is there
	if !valid {
		cur.SessionToken, cur.ExpiresAt, cur.IdentityJSON = "", "", ""
		return cur, a.store.UpsertOIDCSession(ctx, *cur)
	}
	if now.ExpiresAt != "" {
		cur.ExpiresAt = now.ExpiresAt
	}
	if now.Identity != "" {
		cur.IdentityJSON = now.Identity
	}
	return cur, a.store.UpsertOIDCSession(ctx, *cur)
}

// Logout forgets every token here, wipes the fort's outbox and revokes the session at the
// server. The fort's addresses stay, for the next sign-in. If more than discard items wait
// in the outbox, it does nothing and returns how many.
func (a *Account) Logout(ctx context.Context, fort string, discard int) (waiting int, err error) {
	defer a.Changed(fort) // after the lock is free
	defer a.leave(fort)()
	s, err := a.store.OIDCSession(ctx, fort)
	if err != nil {
		return 0, err
	}
	// First: what a page queues while the server is asked must not stay behind.
	if waiting, err = a.store.SignOut(ctx, fort, discard, false); err != nil || waiting > 0 {
		return waiting, err
	}
	a.CancelHeld(ctx, fort)
	if s != nil {
		a.revoke(context.WithoutCancel(ctx), s) // nobody can end it later
	}
	return 0, nil
}

// Remove is Logout that also forgets the fort's addresses. It holds the lock of the
// refreshes, so that none of them stores the sign-in again. It doesn't wait for the
// server to end the session: ended does, for revokeLimit at most. discard and waiting
// are Logout's.
func (a *Account) Remove(ctx context.Context, fort string, discard int) (ended func(), waiting int, err error) {
	ended = func() {}
	defer a.Changed(fort) // after the locks are free
	defer a.leave(fort)()
	s, err := a.store.OIDCSession(ctx, fort)
	if err != nil {
		return ended, 0, err
	}
	if waiting, err = a.store.SignOut(ctx, fort, discard, true); err != nil || waiting > 0 {
		return ended, waiting, err
	}
	a.CancelHeld(ctx, fort)
	a.mu.Lock()
	delete(a.pending, fort)
	delete(a.stale, fort)
	delete(a.spent, fort)
	a.mu.Unlock()
	if s == nil {
		return ended, 0, nil
	}
	var asking sync.WaitGroup
	// Even if the caller left: the token is forgotten here, so nobody can end it later.
	asking.Go(func() { a.revoke(context.WithoutCancel(ctx), s) })
	return asking.Wait, 0, nil
}

// revoke ends the session at the server. That may be gone for good: the user signs out
// here all the same, and soon.
func (a *Account) revoke(ctx context.Context, s *domain.OIDCSession) {
	if s.SessionToken == "" {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, revokeLimit)
	defer cancel()
	if err := a.identity.RevokeSession(ctx, s.ServerURL, s.SessionToken); err != nil {
		slog.Warn("session not revoked at the server", "error", err)
	}
}

// Fort is the configuration of a fort the user signed in to.
func (a *Account) Fort(ctx context.Context, name string) (domain.Fort, error) {
	s, err := a.store.OIDCSession(ctx, name)
	if err != nil {
		return domain.Fort{}, err
	}
	if s == nil {
		return domain.Fort{}, fmt.Errorf("%w: fort '%s'", domain.ErrNotFound, name)
	}
	f := domain.Fort{Name: name, Services: []domain.ServiceConfig{}}
	if s.PylonURL != "" {
		f.Pylon = &s.PylonURL
	} else if s.ServerURL != "" { // stored before forts had a Pylon
		f.Local = true // look for it at its own address
		f.Services = append(f.Services, domain.ServiceConfig{URL: s.ServerURL})
	}
	return f, nil
}

func sessionToken(s *domain.OIDCSession) string {
	if s == nil {
		return ""
	}
	if t, err := time.Parse(time.RFC3339Nano, s.ExpiresAt); err == nil && !t.After(time.Now()) {
		return ""
	}
	return s.SessionToken
}

// Session: the user of this machine is the zero Owner, on every fort.
func (a *Account) Session(ctx context.Context, fort string, _ http.Header) (domain.Caller, error) {
	s := a.Stored(ctx, fort)
	if sessionToken(s) == "" {
		return domain.Caller{}, domain.ErrSignedOut
	}
	var who struct{ Role string }
	json.Unmarshal([]byte(s.IdentityJSON), &who) // no role when unreadable
	return domain.Caller{Role: who.Role}, nil
}

// Token is the fort's OIDC token, refreshed when it is about to expire or a
// backend refused it.
func (a *Account) Token(ctx context.Context, fort string, _ http.Header) string {
	s := a.Stored(ctx, fort)
	if s == nil || s.OIDCToken == "" || s.SessionToken == "" {
		return "" // signed out, or the session was revoked
	}
	if !a.needsRefresh(fort, s) {
		return s.OIDCToken
	}
	defer a.lock(fort)()
	if s = a.Stored(ctx, fort); s == nil || s.OIDCToken == "" {
		return ""
	}
	if !a.needsRefresh(fort, s) {
		return s.OIDCToken // another request did it
	}
	limited, stop := context.WithCancel(ctx)
	defer stop()
	a.mu.Lock()
	if a.leaving[fort] > 0 {
		a.mu.Unlock()
		return ""
	}
	a.refresh[fort] = stop
	a.mu.Unlock()
	t, refused, err := a.identity.Refresh(limited, s.IssuerURL, s.ClientID, s.OIDCRefreshToken, a.Secret(s.IssuerURL))
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.refresh, fort)
	if err != nil {
		slog.Warn("token not refreshed", "fort", fort, "error", err)
		if refused {
			a.spent[fort] = s.OIDCRefreshToken // don't ask again with it
		}
		return s.OIDCToken // the backend answers 401
	}
	s.OwnerSub = ownerSub(s) // the new token may not say
	s.OIDCToken = t.Preferred()
	if t.RefreshToken != "" {
		s.OIDCRefreshToken = t.RefreshToken
	}
	delete(a.stale, fort)
	// Even if the caller left: the old refresh token may already be used up.
	if err := a.store.UpsertOIDCSession(context.WithoutCancel(ctx), *s); err != nil {
		slog.Error("refreshed token not stored", "error", err)
	}
	return s.OIDCToken
}

// RenewSession replaces the Sharkfin session that the server refused with a new one
// from the user's OIDC sign-in, and returns the session token that counts now. It
// asks once: the caller gives up when that one is refused too.
func (a *Account) RenewSession(ctx context.Context, fort, refused string) (string, error) {
	s, err := a.store.OIDCSession(ctx, fort)
	if err != nil {
		return "", err
	}
	if s == nil || s.SessionToken == "" {
		return "", domain.ErrSignedOut
	}
	if s.SessionToken != refused && sessionToken(s) != "" {
		return s.SessionToken, nil // already replaced
	}
	server, token := s.ServerURL, a.Token(ctx, fort, nil)
	if token == "" {
		return "", domain.ErrSignedOut
	}
	fresh, err := a.identity.NewSession(ctx, server, domain.Tokens{IDToken: token})
	if err != nil {
		return "", err
	}
	defer a.lock(fort)()
	cur, err := a.store.OIDCSession(ctx, fort)
	if err != nil {
		return "", err
	}
	if cur == nil || cur.SessionToken != s.SessionToken || cur.ServerURL != server {
		// Signed out, or signed in again, meanwhile: this session is nobody's.
		a.revoke(ctx, &domain.OIDCSession{ServerURL: server, SessionToken: fresh.Token})
		if t := sessionToken(cur); t != "" {
			return t, nil
		}
		return "", domain.ErrSignedOut
	}
	cur.OwnerSub = ownerSub(cur)
	cur.SessionToken, cur.ExpiresAt, cur.IdentityJSON = fresh.Token, fresh.ExpiresAt, fresh.Identity
	if err := a.store.UpsertOIDCSession(ctx, *cur); err != nil {
		return "", err
	}
	return fresh.Token, nil
}

func (a *Account) needsRefresh(fort string, s *domain.OIDCSession) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if s.OIDCRefreshToken == "" || a.spent[fort] == s.OIDCRefreshToken {
		return false
	}
	return a.stale[fort] == s.OIDCToken || a.identity.ExpiresWithin(s.OIDCToken, refreshMargin)
}

// ServiceToken: Sharkfin has a session token of its own; the OIDC token goes to
// the fort-wide services Pylon lists.
func (a *Account) ServiceToken(ctx context.Context, fort string, svc domain.TrackedService, h http.Header) string {
	if svc.Hosted() {
		return ""
	}
	s := a.Stored(ctx, fort)
	if s == nil {
		return ""
	}
	// The address that gave us the session gets it back, however it was found.
	if svc.Name == domain.SharkfinService || strings.TrimRight(svc.BaseURL, "/") == strings.TrimRight(s.ServerURL, "/") {
		if strings.TrimRight(svc.BaseURL, "/") != strings.TrimRight(s.ServerURL, "/") {
			return "" // it moved: its new address has not given us this session
		}
		return sessionToken(s)
	}
	if !svc.MayGetUserToken() {
		return ""
	}
	return a.Token(ctx, fort, h)
}

func (a *Account) Refused(fort, token string, _ http.Header) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.stale[fort] = token // no effect when it isn't the OIDC token
}

// SignedOut has nothing to forget: Logout and CheckSession did it.
func (a *Account) SignedOut(http.Header) {}

func (a *Account) SignIn(string) string       { return "" }
func (a *Account) SignInFound(string, string) {}

func (a *Account) Background(ctx context.Context, fort string) string { return a.Token(ctx, fort, nil) }

func (a *Account) RejectBackground(fort, token string) {
	a.Refused(fort, token, nil)
}
