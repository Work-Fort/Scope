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

	"github.com/Work-Fort/Scope/go/scope/internal/oidc"
	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
)

const own = "https://fort.example"

// browser is a browser with its cookies, at own.
type browser struct {
	t       *testing.T
	s       *Server
	cookies map[string]*http.Cookie
}

func setupBrowser(t *testing.T) (*testfort.Fort, *BrowserAuth, *Server, *browser) {
	f, a, plain := setup(t)
	b := NewBrowserAuth(a, oidc.New())
	s := New(Options{Ports: testPorts, Store: plain.Store, Auth: b, Browser: b, Fort: "one", PublicOrigin: own,
		Web: fstest.MapFS{"index.html": {Data: []byte("shell")}}})
	s.refresh(context.Background(), "one", "")
	t.Cleanup(s.users.close)
	return f, b, s, newBrowser(t, s)
}

func newBrowser(t *testing.T, s *Server) *browser { return &browser{t, s, map[string]*http.Cookie{}} }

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
		if !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteLaxMode || c.Path != "/" || c.Domain != "" || !strings.HasPrefix(c.Name, "__Host-") {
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
	resp, err := (&http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}).Get(v.URL)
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
	name, value, _ := strings.Cut(f.SignIn("alice"), "=")
	b.cookies["passport"] = &http.Cookie{Name: name, Value: value}
	if !b.signedIn() || b.do("GET", messages, "", "").Code != 200 {
		t.Error("the password session doesn't count")
	}
	h := others(http.Header{"Cookie": {"a=1; __Host-workfort_session=s; workfort_session=t", "__Host-workfort_signin=u; b=2"}})
	if got := h.Get("Cookie"); got != "a=1; b=2" {
		t.Errorf("others: %q", got)
	}
}
