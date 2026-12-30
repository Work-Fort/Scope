// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/netx"
	"github.com/Work-Fort/Scope/go/scope/internal/oidc"
	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
)

const own = "https://fort.example"

// browser is a browser with its cookies, at own.
type browser struct {
	t       *testing.T
	s       *Server
	cookies map[string]*http.Cookie
	// provider reaches the OIDC provider.
	provider http.RoundTripper
}

func setupBrowser(t *testing.T) (*testfort.Fort, *BrowserAuth, *Server, *browser) {
	f, a, plain := setup(t)
	f.Secure(t)
	b := NewBrowserAuth(a, oidc.New())
	s := New(Options{Ports: testPorts, Store: plain.Store, Auth: b, Browser: b, Fort: "one", PublicOrigin: own,
		Web: fstest.MapFS{"index.html": {Data: []byte("shell")}}})
	s.refresh(context.Background(), "one", "")
	t.Cleanup(s.users.close)
	return f, b, s, newBrowser(t, s)
}

func newBrowser(t *testing.T, s *Server) *browser {
	return &browser{t, s, map[string]*http.Cookie{}, &http.Transport{TLSClientConfig: netx.TLSConfig(), DisableKeepAlives: true}}
}

// plant gives the browser a session of the fort's own sign-in service.
func (b *browser) plant(f *testfort.Fort, name string) {
	key, value, _ := strings.Cut(f.SignIn(name), "=")
	b.cookies[key] = &http.Cookie{Name: key, Value: value}
}

func (b *browser) header() string {
	var out []string
	for _, c := range b.cookies {
		out = append(out, c.Name+"="+c.Value)
	}
	slices.Sort(out)
	return strings.Join(out, "; ")
}

func (b *browser) do(method, path, origin, body string) *httptest.ResponseRecorder {
	h := http.Header{"Content-Type": {"application/json"}}
	if c := b.header(); c != "" {
		h.Set("Cookie", c)
	}
	if origin != "" {
		h.Set("Origin", origin)
	}
	w := ask(b.s, method, path, h, body)
	for _, c := range w.Result().Cookies() {
		if ours := domain.ReservedCookie(c.Name); !ours && !c.HttpOnly || ours && (!c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteLaxMode || c.Path != "/" || c.Domain != "" || !strings.HasPrefix(c.Name, "__Host-")) {
			b.t.Errorf("a weak cookie: %s", c)
		}
		if c.MaxAge < 0 {
			delete(b.cookies, c.Name)
		} else {
			b.cookies[c.Name] = c
		}
	}
	return w
}

// start presses the button and follows the provider; it returns the callback's address.
func (b *browser) start(back string) string {
	b.t.Helper()
	body, _ := json.Marshal(map[string]string{"return_to": back})
	w := b.do("POST", "/forts/one/api/sign-in/start", own, string(body))
	var v struct {
		URL string `json:"auth_url"`
	}
	if json.Unmarshal(w.Body.Bytes(), &v); w.Code != 200 || v.URL == "" {
		b.t.Fatalf("start: %d %s", w.Code, w.Body)
	}
	q, _ := url.Parse(v.URL)
	if g := q.Query().Get; g("code_challenge_method") != "S256" || g("code_challenge") == "" || g("state") == "" || g("nonce") == "" || g("redirect_uri") != own+"/auth/callback" {
		b.t.Errorf("authorize: %s", v.URL)
	}
	resp, err := (&http.Client{Transport: b.provider, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}).Get(v.URL)
	if err != nil {
		b.t.Fatal(err)
	}
	resp.Body.Close()
	return strings.TrimPrefix(resp.Header.Get("Location"), own)
}

func (b *browser) callback(path string) (location string) {
	b.t.Helper()
	w := b.do("GET", path, "", "")
	if w.Code != 303 || w.Header().Get("Referrer-Policy") != "no-referrer" || w.Header().Get("Cache-Control") != "no-store" {
		b.t.Errorf("callback: %d %v", w.Code, w.Header())
	}
	return w.Header().Get("Location")
}

func (b *browser) signIn() {
	b.t.Helper()
	if to := b.callback(b.start("/forts/one/chat")); to != "/forts/one/chat" || !b.signedIn() {
		b.t.Fatalf("not signed in; sent to %s", to)
	}
}

func (b *browser) signedIn() bool {
	return strings.Contains(b.do("GET", "/forts/one/api/session", "", "").Body.String(), `"authenticated":true`)
}

func TestBrowserSignIn(t *testing.T) {
	f, a, _, b := setupBrowser(t)
	if w := b.do("GET", "/forts/one/api/sign-in", "", ""); w.Body.String() != `{"oidc":true,"password":true}` {
		t.Errorf("methods: %s", w.Body)
	}
	if b.signedIn() {
		t.Fatal("signed in already")
	}
	w := b.do("GET", b.start("/forts/one/chat?m=1#x"), "", "")
	if to := w.Header().Get("Location"); to != "/forts/one/chat?m=1#x" {
		t.Errorf("sent to %s", to)
	}
	var tokens []string
	for _, s := range a.browsers {
		tokens = append(tokens, s.tokens.IDToken, s.tokens.AccessToken, s.tokens.RefreshToken, s.sharkfin.Token)
	}
	if len(tokens) != 4 || slices.Contains(tokens, "") || len(a.attempts) != 0 {
		t.Fatalf("session: %q, %d attempts left", tokens, len(a.attempts))
	}
	session := b.do("GET", "/forts/one/api/session", "", "")
	if session.Body.String() != `{"authenticated":true,"role":"admin"}` {
		t.Errorf("session: %s", session.Body)
	}
	for _, seen := range []string{b.header(), w.Body.String(), w.Header().Get("Location"), session.Body.String(), b.do("GET", "/forts/one/api/services", "", "").Body.String()} {
		for _, token := range tokens {
			if strings.Contains(seen, token) {
				t.Errorf("the browser gets a token: %s", seen)
			}
		}
	}
	f.Take()
	if w := b.do("GET", messages, "", ""); w.Code != 200 {
		t.Errorf("messages: %d", w.Code)
	}
	if got := f.Take(); len(got) != 1 || got[0].Bearer != tokens[3] || got[0].Cookie != "" {
		t.Errorf("Sharkfin got %+v", got)
	}
}

func TestCallbackIsStrict(t *testing.T) {
	f, a, s, b := setupBrowser(t)
	const refused = "/forts/one/chat?sign_in_error=expired"
	change := func(callback, key, value string) string {
		u, _ := url.Parse(callback)
		q := u.Query()
		q.Set(key, value)
		return u.Path + "?" + q.Encode()
	}
	good := b.start("/forts/one/chat")
	if to := b.callback(change(good, "state", "wrong")); to != refused {
		t.Errorf("a wrong state: %s", to)
	}
	if to := b.callback(good); to != "/?sign_in_error=expired" {
		t.Errorf("the attempt counted again: %s", to)
	}
	// Someone else's callback, as a link: this browser began nothing, or something else.
	good = b.start("/forts/one/chat")
	victim := newBrowser(t, s)
	if to := victim.callback(good); to != "/?sign_in_error=expired" {
		t.Errorf("another browser's callback: %s", to)
	}
	victim.start("/forts/one/chat")
	if to := victim.callback(good); to != refused {
		t.Errorf("another browser's callback during a sign-in: %s", to)
	}
	if to := b.callback(change(good, "iss", "https://other.example")); to != refused {
		t.Errorf("another issuer: %s", to)
	}
	if to := b.callback(change(b.start("/forts/one/chat"), "error", "access_denied")); to != "/forts/one/chat?sign_in_error=declined" {
		t.Errorf("the provider's no: %s", to)
	}
	// The verifier must fit the code: here it is another attempt's.
	other := b.start("/")
	good = b.start("/forts/one/chat")
	code := func(c string) string { u, _ := url.Parse(c); return u.Query().Get("code") }
	if to := b.callback(change(good, "code", code(other))); to != "/forts/one/chat?sign_in_error=failed" {
		t.Errorf("another attempt's code: %s", to)
	}
	for name, claims := range map[string]map[string]any{
		"nonce": {"nonce": "x"}, "issuer": {"iss": "https://other.example"}, "audience": {"aud": "other"}, "subject": {"sub": ""},
	} {
		f.Set(func() { f.Claims = claims })
		if to := b.callback(b.start("/forts/one/chat")); to != "/forts/one/chat?sign_in_error=failed" {
			t.Errorf("a wrong %s: %s", name, to)
		}
	}
	f.Set(func() { f.Claims = nil })
	late := b.start("/forts/one/chat")
	a.now = func() time.Time { return time.Now().Add(attemptLife + time.Second) }
	if to := b.callback(late); to != refused {
		t.Errorf("a late callback: %s", to)
	}
	a.now = time.Now
	if len(a.browsers) != 0 || b.signedIn() || victim.signedIn() {
		t.Error("a refused callback signed someone in")
	}
	good = b.start("/forts/one/chat")
	if w := b.do("HEAD", good, "", ""); w.Code != 405 {
		t.Errorf("HEAD: %d", w.Code)
	}
	if to := b.callback(good); to != "/forts/one/chat" {
		t.Errorf("HEAD used the attempt up: %s", to)
	}
}

func TestReturnPath(t *testing.T) {
	for raw, want := range map[string]string{
		"/": "/", "/forts/one/chat?a=b#c": "/forts/one/chat?a=b#c", "/a%20b": "/a%20b",
		"": "/", "chat": "/", "//evil.example": "/", "///evil.example": "/", `/\evil.example`: "/", `\/evil.example`: "/", "/%2fevil.example": "/", "/%5cevil.example": "/",
		"https://evil.example": "/", "https:evil.example": "/", "javascript:alert(1)": "/", "/\t/evil.example": "/", "/\n/evil.example": "/", " //evil.example": "/",
		"/x\r\nSet-Cookie: a=b": "/", "/auth/callback?code=x": "/", "/" + strings.Repeat("a", maxBack): "/", "/%zz": "/",
	} {
		if got := localPath(raw); got != want {
			t.Errorf("%q: %q, want %q", raw, got, want)
		}
	}
	_, _, _, b := setupBrowser(t)
	if to := b.callback(b.start("//evil.example/x")); to != "/" {
		t.Errorf("sent to %s", to)
	}
}

func TestSignInNeedsOurPage(t *testing.T) {
	_, a, s, b := setupBrowser(t)
	for _, origin := range []string{"", "null", "https://other.example", "http://fort.example", "https://fort.example.evil.example"} {
		if w := b.do("POST", "/forts/one/api/sign-in/start", origin, `{}`); w.Code != 403 || len(b.cookies) != 0 {
			t.Errorf("start from %q: %d", origin, w.Code)
		}
	}
	b.signIn()
	const sibling = "https://other-fort.example"
	for _, path := range []string{"/forts/one/api/sign-out", messages, "/forts/one/api/admin/services", "/forts/one/api/auth/v1/x"} {
		for _, origin := range []string{sibling, ""} {
			if w := b.do("POST", path, origin, `{}`); w.Code != 403 {
				t.Errorf("%s from %q: %d", path, origin, w.Code)
			}
		}
	}
	if w := b.do("POST", messages, own, `{}`); w.Code != 201 {
		t.Errorf("control: %d", w.Code)
	}
	if !b.signedIn() || len(a.browsers) != 1 {
		t.Error("another site signed the user out")
	}
	// Anyone on the site may set a cookie without the prefix.
	planted := newBrowser(t, s)
	planted.cookies["x"] = &http.Cookie{Name: sessionName, Value: b.cookies["__Host-"+sessionName].Value}
	if planted.signedIn() {
		t.Error("the session counts in a cookie that a sibling can set")
	}
}

func TestBrowserSignOut(t *testing.T) {
	f, a, s, b := setupBrowser(t)
	b.signIn()
	other := newBrowser(t, s)
	other.signIn()
	old := *b.cookies["__Host-"+sessionName]
	var refresh, sharkfin string
	for _, x := range a.browsers {
		if x == a.find("one", http.Header{"Cookie": {b.header()}}) {
			refresh, sharkfin = x.tokens.RefreshToken, x.sharkfin.Token
		}
	}
	srv := httptest.NewServer(s)
	defer srv.Close()
	shell, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(srv.URL, "http")+"/ws/shell", http.Header{"Cookie": {b.header()}, "Origin": {own}})
	if err != nil {
		t.Fatal(err)
	}
	defer shell.Close()
	if w := b.do("POST", "/forts/one/api/sign-out", own, ""); w.Code != 204 || len(b.cookies) != 0 {
		t.Errorf("sign-out: %d, cookies left: %s", w.Code, b.header())
	}
	shell.SetReadDeadline(time.Now().Add(5 * time.Second))
	for err == nil {
		_, _, err = shell.ReadMessage()
	}
	if !websocket.IsCloseError(err, websocket.CloseNoStatusReceived) {
		t.Errorf("the shell goes on: %v", err)
	}
	b.cookies["old"] = &old
	if b.signedIn() || b.do("GET", messages, "", "").Code != 401 {
		t.Error("the old cookie still works")
	}
	f.Set(func() {
		if !slices.Equal(f.Revoked, []string{refresh}) {
			t.Errorf("revoked at the provider: %q", f.Revoked)
		}
	})
	if _, valid, err := a.identity.CheckSession(context.Background(), f.URL+"/sf", sharkfin); valid || err != nil {
		t.Errorf("the Sharkfin session goes on: %v", err)
	}
	if !other.signedIn() {
		t.Error("the user's other browser was signed out too")
	}
	if w := b.do("POST", "/forts/one/api/sign-out", own, ""); w.Code != 204 {
		t.Errorf("again: %d", w.Code)
	}
}

func TestBrowserSessionsStayApart(t *testing.T) {
	f, a, s, alice := setupBrowser(t)
	alice.signIn()
	f.Set(func() { f.Claims = map[string]any{"sub": "bob"} })
	bob := newBrowser(t, s)
	bob.signIn()
	owner := func(b *browser) any {
		c, err := a.Session(context.Background(), "one", http.Header{"Cookie": {b.header()}})
		if err != nil {
			t.Fatal(err)
		}
		return c.Owner
	}
	if owner(alice) == owner(bob) || alice.header() == bob.header() {
		t.Error("two users are one")
	}
	h := http.Header{"Cookie": {alice.header()}}
	if _, err := a.Session(context.Background(), "two", h); err == nil || a.Token(context.Background(), "two", h) != "" || a.Background(context.Background(), "two") != "" {
		t.Error("the session counts at another fort")
	}
	for _, x := range [][2]string{{"GET", "sign-in"}, {"POST", "sign-in/start"}, {"POST", "sign-out"}} {
		if w := alice.do(x[0], "/forts/two/api/"+x[1], own, "{}"); w.Code < 400 {
			t.Errorf("%s of fort two: %d", x[1], w.Code)
		}
	}
	f.Take()
	alice.do("GET", "/forts/two/api/sharkfin/x", "", "")
	for _, r := range f.Take() {
		if r.Bearer+r.Cookie != "" {
			t.Errorf("credentials reached fort two: %+v", r)
		}
	}
	// The next user of a browser gets a session of their own, and the earlier one ends.
	before := alice.header()
	alice.signIn()
	if alice.header() == before || owner(alice) != owner(bob) {
		t.Error("the session of the earlier user goes on")
	}
	alice.cookies = map[string]*http.Cookie{"x": {Name: strings.Split(before, "=")[0], Value: strings.SplitN(before, "=", 2)[1]}}
	if alice.signedIn() {
		t.Error("the replaced session still works")
	}
}

func TestBrowserSessionEnds(t *testing.T) {
	ctx := context.Background()
	at := func(a *BrowserAuth, d time.Duration) { a.now = func() time.Time { return time.Now().Add(d) } }
	t.Run("revoked at the fort", func(t *testing.T) {
		f, a, _, b := setupBrowser(t)
		b.signIn()
		f.Revoke()
		at(a, recheckAfter+time.Second)
		if b.signedIn() || len(a.browsers) != 0 {
			t.Error("goes on")
		}
	})
	t.Run("idle", func(t *testing.T) {
		_, a, _, b := setupBrowser(t)
		b.signIn()
		at(a, sessionIdle)
		if b.signedIn() {
			t.Error("goes on")
		}
	})
	t.Run("refresh", func(t *testing.T) {
		f, a, _, b := setupBrowser(t)
		f.Set(func() { f.TokenLife = time.Minute }) // within the margin: due at once
		b.signIn()
		h := http.Header{"Cookie": {b.header()}}
		first := a.Token(ctx, "one", h)
		f.Set(func() { f.TokenLife = time.Hour })
		second := a.Token(ctx, "one", h)
		if first == "" || second == first || a.Token(ctx, "one", h) != second {
			t.Error("not refreshed once")
		}
	})
	t.Run("refresh refused", func(t *testing.T) {
		f, a, _, b := setupBrowser(t)
		f.Set(func() { f.TokenLife = time.Minute })
		b.callback(b.start("/"))
		f.Revoke()
		if b.signedIn() || len(a.browsers) != 0 {
			t.Error("goes on")
		}
	})
	t.Run("refreshed as someone else", func(t *testing.T) {
		f, a, _, b := setupBrowser(t)
		f.Set(func() { f.TokenLife = time.Minute })
		b.callback(b.start("/"))
		f.Set(func() { f.Claims = map[string]any{"sub": "bob"} })
		if b.signedIn() || len(a.browsers) != 0 {
			t.Error("goes on")
		}
	})
	t.Run("provider and fort down", func(t *testing.T) {
		f, a, _, b := setupBrowser(t)
		b.signIn()
		f.Close()
		f.Provider.Close()
		at(a, recheckAfter+time.Second)
		if !b.signedIn() {
			t.Error("an outage signed the user out")
		}
	})
}

// TestPasswordSignInBeside: the fort's own sign-in service works as before, and never
// sees our cookies.
func TestPasswordSignInBeside(t *testing.T) {
	f, _, _, b := setupBrowser(t)
	b.plant(f, "alice")
	if !b.signedIn() || b.do("GET", messages, "", "").Code != 200 {
		t.Error("the password session doesn't count")
	}
	h := others(http.Header{"Cookie": {"a=1; __Host-workfort_session=s; workfort_session=t", "__Host-workfort_signin=u; b=2"}})
	if got := h.Get("Cookie"); got != "a=1; b=2" {
		t.Errorf("others: %q", got)
	}
	if w := b.do("POST", "/forts/one/api/sign-out", own, ""); w.Code != 204 || len(b.cookies) != 0 || f.SignedIn("alice") {
		t.Errorf("sign-out: %d, cookies left: %s", w.Code, b.header())
	}
}

// TestSignInsDoNotMix: Alice signed in with a password, then Bob with OpenID Connect, in
// one browser. However Bob's session ends, Alice's must not take over.
func TestSignInsDoNotMix(t *testing.T) {
	ctx := context.Background()
	// The worst case: Alice's cookie is still there beside Bob's session, and good.
	both := func(t *testing.T) (*testfort.Fort, *BrowserAuth, *Server, *browser) {
		f, a, s, b := setupBrowser(t)
		b.signIn()
		b.plant(f, "alice")
		return f, a, s, b
	}
	nobody := func(t *testing.T, a *BrowserAuth, b *browser) {
		t.Helper()
		h := http.Header{"Cookie": {b.header()}}
		if b.signedIn() || a.Token(ctx, "one", h) != "" || a.ServiceToken(ctx, "one", domain.TrackedService{Name: "x"}, h) != "" || b.do("GET", messages, "", "").Code != 401 {
			t.Error("the browser is signed in as Alice")
		}
		if w := b.do("GET", "/forts/one/api/auth/v1/token", "", ""); w.Code != 401 {
			t.Errorf("the sign-in service got Alice's cookie: %d %s", w.Code, w.Body)
		}
	}
	t.Run("the switch ends the earlier login", func(t *testing.T) {
		f, a, _, b := setupBrowser(t)
		b.plant(f, "alice")
		if !b.signedIn() {
			t.Fatal("control: Alice isn't signed in")
		}
		b.signIn()
		if c, err := a.Session(ctx, "one", http.Header{"Cookie": {b.header()}}); err != nil || !strings.HasPrefix(c.Owner.UserID, "oidc:") {
			t.Errorf("signed in as %+v, %v", c.Owner, err)
		}
		if f.SignedIn("alice") || len(b.cookies) != 1 {
			t.Errorf("Alice's login goes on; cookies: %s", b.header())
		}
	})
	t.Run("expiry", func(t *testing.T) {
		_, a, _, b := both(t)
		a.now = func() time.Time { return time.Now().Add(sessionLife) }
		nobody(t, a, b)
	})
	t.Run("revoked at the fort", func(t *testing.T) {
		f, a, _, b := both(t)
		f.Revoke()
		b.plant(f, "alice")
		a.now = func() time.Time { return time.Now().Add(recheckAfter + time.Second) }
		nobody(t, a, b)
	})
	t.Run("restart", func(t *testing.T) {
		_, a, _, b := both(t)
		a.mu.Lock()
		clear(a.browsers)
		a.mu.Unlock()
		nobody(t, a, b)
	})
	t.Run("sign-out", func(t *testing.T) {
		f, a, _, b := both(t)
		if w := b.do("POST", "/forts/one/api/sign-out", own, ""); w.Code != 204 || len(b.cookies) != 0 || f.SignedIn("alice") {
			t.Errorf("sign-out: %d, cookies left: %s", w.Code, b.header())
		}
		nobody(t, a, b)
	})
	t.Run("sign-out while the sign-in service is down", func(t *testing.T) {
		f, a, _, b := both(t)
		alice := b.cookies[domain.PasswordCookie]
		f.Passport(false, true)
		if w := b.do("POST", "/forts/one/api/sign-out", own, ""); w.Code != 200 || w.Body.String() != `{"signed_out":true,"upstream_ended":false}` {
			t.Errorf("sign-out: %d %s", w.Code, w.Body)
		}
		if b.cookies[domain.PasswordCookie] != nil || len(a.browsers) != 0 {
			t.Error("not signed out here")
		}
		f.Passport(true, true)
		b.cookies[domain.PasswordCookie] = alice // a browser that kept it
		nobody(t, a, b)
	})
	t.Run("a new password sign-in counts", func(t *testing.T) {
		f, a, _, b := both(t)
		sign := func(email string) int {
			return b.do("POST", "/forts/one/api/auth/v1/sign-in/email", own, `{"email":"`+email+`","password":"x"}`).Code
		}
		if code := sign(""); code != 401 || len(a.browsers) != 1 {
			t.Errorf("a wrong password ended the session: %d", code)
		}
		if code := sign("carol@example.com"); code != 200 || len(a.browsers) != 0 {
			t.Errorf("sign-in: %d, %d sessions left", code, len(a.browsers))
		}
		c, err := a.Session(ctx, "one", http.Header{"Cookie": {b.header()}})
		if err != nil || c.Owner.UserID != "user-carol" || len(b.cookies) != 1 {
			t.Errorf("signed in as %+v, %v; cookies: %s", c.Owner, err, b.header())
		}
		f.Set(func() {
			if len(f.Revoked) != 1 {
				t.Errorf("revoked: %q", f.Revoked)
			}
			if len(f.PasswordSignIns) != 2 {
				t.Errorf("%d password sign-ins", len(f.PasswordSignIns))
			}
			for _, r := range f.PasswordSignIns {
				if r.Bearer != "" || r.Cookie != "" {
					t.Errorf("the sign-in came with earlier credentials: %+v", r)
				}
			}
		})
	})
	t.Run("so does one under the cookie's HTTPS name", func(t *testing.T) {
		f, a, _, b := both(t)
		f.Set(func() { f.AuthCookies = []string{"__Secure-better-auth.session_token=carol; Path=/; Secure; HttpOnly"} })
		if w := b.do("POST", "/forts/one/api/auth/v1/sign-in/email", own, `{"email":"carol@example.com"}`); w.Code != 200 || len(a.browsers) != 0 {
			t.Errorf("sign-in: %d, %d sessions left", w.Code, len(a.browsers))
		}
		if got := b.header(); got != "__Secure-better-auth.session_token=carol" {
			t.Errorf("Alice's cookie is left: %s", got)
		}
	})
	const signIn, other = "/v1/sign-in/email", "/v1/update-user"
	for _, x := range []struct{ name, method, path, origin, cookie string }{
		{"another route sets a session cookie", "POST", other, own, "better-auth.session_token=alice"},
		{"another route sets one under the HTTPS name", "POST", other, own, "__Secure-better-auth.session_token=alice"},
		{"another route is read", "GET", other, "", "better-auth.session_token=alice"},
		{"a name that ends the same", "POST", signIn, own, "x-better-auth.session_token=alice"},
		{"an unknown prefix", "POST", signIn, own, "__Host-better-auth.session_token=alice"},
		{"an empty cookie", "POST", signIn, own, "better-auth.session_token="},
		{"an expired cookie", "POST", signIn, own, "better-auth.session_token=alice; Expires=Thu, 01 Jan 1970 00:00:00 GMT"},
		{"another site's page", "POST", signIn, "https://two.example", "better-auth.session_token=alice"},
	} {
		t.Run("no switch: "+x.name, func(t *testing.T) {
			f, a, _, b := both(t)
			f.Set(func() { f.AuthCookies = []string{x.cookie + "; Path=/; Secure; HttpOnly"} })
			want := 200
			if x.origin != "" && x.origin != own {
				want = 403
			}
			if w := b.do(x.method, "/forts/one/api/auth"+x.path, x.origin, `{"email":"alice@example.com"}`); w.Code != want {
				t.Errorf("answer: %d, want %d", w.Code, want)
			}
			b.plant(f, "alice") // whatever the answer did to it
			c, err := a.Session(ctx, "one", http.Header{"Cookie": {b.header()}})
			if err != nil || !strings.HasPrefix(c.Owner.UserID, "oidc:") || len(a.browsers) != 1 {
				t.Errorf("Bob's session is gone: %+v, %v", c.Owner, err)
			}
			a.mu.Lock()
			clear(a.browsers)
			a.mu.Unlock()
			nobody(t, a, b)
		})
	}
}

// TestSignOutSaysWhatFailed: here the session is over at once, also when the provider
// can't be told.
func TestSignOutSaysWhatFailed(t *testing.T) {
	f, a, _, b := setupBrowser(t)
	b.signIn()
	f.Provider.Close()
	if w := b.do("POST", "/forts/one/api/sign-out", own, ""); w.Code != 200 || w.Body.String() != `{"signed_out":true,"upstream_ended":false}` {
		t.Errorf("sign-out: %d %s", w.Code, w.Body)
	}
	if len(a.browsers) != 0 || len(b.cookies) != 0 || b.signedIn() {
		t.Error("not signed out here")
	}
}

// gate holds up the check of a refreshed ID token.
type gate struct {
	IdentityProvider
	entered, open chan struct{}
	fresh         domain.Tokens // what the provider gave
}

func (g *gate) RefreshBrowser(ctx context.Context, l domain.Login, refresh string) (domain.Tokens, bool, error) {
	t, refused, err := g.IdentityProvider.RefreshBrowser(ctx, l, refresh)
	g.fresh = t
	return t, refused, err
}

func (g *gate) Subject(l domain.Login, token string, nonce bool) (string, error) {
	if !nonce {
		g.entered <- struct{}{}
		<-g.open
	}
	return g.IdentityProvider.Subject(l, token, nonce)
}

func TestRefreshedTokenIsCheckedFirst(t *testing.T) {
	for _, x := range []struct {
		name    string
		sub     string
		signOut bool
	}{{"someone else's", "bob", false}, {"signed out meanwhile", "tester", true}, {"both", "bob", true}} {
		t.Run(x.name, func(t *testing.T) {
			ctx := context.Background()
			f, a, _, b := setupBrowser(t)
			g := &gate{IdentityProvider: a.identity, entered: make(chan struct{}, 1), open: make(chan struct{})}
			a.identity = g
			f.Set(func() { f.TokenLife = time.Minute }) // within the margin: due at once
			b.callback(b.start("/"))
			h := http.Header{"Cookie": {b.header()}}
			first := a.Background(ctx, "one")
			a.mu.Lock()
			old := a.browsers[cookieKey(b.cookies["__Host-"+sessionName])].tokens.RefreshToken
			a.mu.Unlock()
			f.Set(func() { f.TokenLife, f.Claims = time.Hour, map[string]any{"sub": x.sub} })

			answers := make(chan string, 16)
			sharkfin := domain.TrackedService{Name: domain.SharkfinService, BaseURL: f.URL + "/sf"}
			for i := range 8 {
				go func() {
					if i%2 == 0 {
						answers <- a.ServiceToken(ctx, "one", sharkfin, h)
					} else {
						answers <- a.Token(ctx, "one", h)
					}
				}()
			}
			<-g.entered
			if got := a.Background(ctx, "one"); first == "" || got != first {
				t.Errorf("background work got %q, want the checked token", got)
			}
			signedOut := make(chan int, 1)
			if x.signOut {
				go func() { signedOut <- b.do("POST", "/forts/one/api/sign-out", own, "").Code }()
				for deadline := time.Now().Add(5 * time.Second); a.find("one", h) != nil; time.Sleep(time.Millisecond) {
					if time.Now().After(deadline) {
						t.Fatal("the sign-out waits for the provider")
					}
				}
				if got := a.Background(ctx, "one"); got != "" {
					t.Errorf("background work after the sign-out got %q", got)
				}
			}
			stop, seen := make(chan struct{}), make(chan string, 1)
			go func() { // all the time while the session ends
				for {
					select {
					case <-stop:
						seen <- ""
						return
					default:
						if got := a.Background(ctx, "one"); got != "" && got != first {
							seen <- got
							return
						}
					}
				}
			}()
			close(g.open)
			for range 8 {
				if got := <-answers; got != "" {
					t.Errorf("a request got %q", got)
				}
			}
			close(stop)
			if got := <-seen; got != "" {
				t.Errorf("background work got the refused token %q", got)
			}
			if x.signOut {
				if code := <-signedOut; code != 204 {
					t.Errorf("sign-out: %d", code)
				}
			}
			if a.Background(ctx, "one") != "" || a.find("one", h) != nil {
				t.Error("the session goes on")
			}
			f.Set(func() {
				if g.fresh.RefreshToken == "" || !slices.Contains(f.Revoked, g.fresh.RefreshToken) || !slices.Contains(f.Revoked, old) {
					t.Errorf("revoked %q, want %q and %q", f.Revoked, old, g.fresh.RefreshToken)
				}
			})
		})
	}
}

// TestBrowserSignInPlainHTTP: a self-hosted fort with everything on http. The cookies
// work there, without the attributes that need https, and a forged token doesn't.
func TestBrowserSignInPlainHTTP(t *testing.T) {
	const page = "http://fort.lan"
	f, a, plain := setup(t)
	f.Set(func() { f.TokenLife = time.Minute }) // always due for a refresh
	b := NewBrowserAuth(a, oidc.New())
	s := New(Options{Ports: testPorts, Store: plain.Store, Auth: b, Browser: b, Fort: "one", PublicOrigin: page,
		Web: fstest.MapFS{"index.html": {Data: []byte("shell")}}})
	s.refresh(context.Background(), "one", "")
	t.Cleanup(s.users.close)
	signIn := func() (to string, set []*http.Cookie) {
		t.Helper()
		w := ask(s, "POST", "/forts/one/api/sign-in/start", http.Header{"Content-Type": {"application/json"}, "Origin": {page}}, `{"return_to":"/x"}`)
		var v struct {
			URL string `json:"auth_url"`
		}
		if json.Unmarshal(w.Body.Bytes(), &v); w.Code != 200 || v.URL == "" {
			t.Fatalf("start: %d %s", w.Code, w.Body)
		}
		resp, err := (&http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}).Get(v.URL)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		attempt := w.Result().Cookies()[0]
		w = ask(s, "GET", strings.TrimPrefix(resp.Header.Get("Location"), page), cookie(attempt.Name+"="+attempt.Value), "")
		for _, c := range w.Result().Cookies() {
			if c.MaxAge >= 0 {
				set = append(set, c)
			}
		}
		return w.Header().Get("Location"), append(set, attempt)
	}
	to, set := signIn()
	if to != "/x" || len(set) != 2 {
		t.Fatalf("sent to %s with %v", to, set)
	}
	for _, c := range set {
		if c.Secure || strings.HasPrefix(c.Name, "__") || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode {
			t.Errorf("cookie: %s", c)
		}
	}
	session := func() string {
		return ask(s, "GET", "/forts/one/api/session", cookie(set[0].Name+"="+set[0].Value), "").Body.String()
	}
	before := f.Exchanged()
	if got := session(); !strings.Contains(got, `"authenticated":true`) || f.Exchanged() <= before {
		t.Errorf("session: %s after %d refreshes", got, f.Exchanged()-before)
	}
	f.Set(func() { f.Forged = true })
	if got := session(); !strings.Contains(got, `"authenticated":false`) {
		t.Errorf("a forged token after a refresh: %s", got)
	}
	if to, set := signIn(); to != "/x?sign_in_error=failed" || len(set) != 1 {
		t.Errorf("a forged token: sent to %s with %v", to, set)
	}
}
