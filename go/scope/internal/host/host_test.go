// SPDX-License-Identifier: Apache-2.0

package host

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/pem"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/discovery"
	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
	"github.com/Work-Fort/Scope/go/scope/internal/notify"
	"github.com/Work-Fort/Scope/go/scope/internal/oidc"
	"github.com/Work-Fort/Scope/go/scope/internal/proxy"
	"github.com/Work-Fort/Scope/go/scope/internal/server"
	"github.com/Work-Fort/Scope/go/scope/internal/store"
	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// app is a launch of an app: its host and what its WebView would send.
type app struct {
	*Host
	t      *testing.T
	boot   loopback.Bootstrap
	cookie string
	signed chan error
}

func launch(t *testing.T, db string) *app { return launchWith(t, db, func(*Options) {}) }

func launchWith(t *testing.T, db string, change func(*Options)) *app {
	a := &app{t: t, signed: make(chan error, 1)}
	st, err := store.Open(context.Background(), db)
	if err != nil {
		t.Fatal(err)
	}
	o := Options{Web: fstest.MapFS{"index.html": {Data: []byte("shell")}}, Store: st, Identity: oidc.New(),
		Ports: server.Ports{
			Proxy:                    proxy.New(proxy.DefaultLimits),
			NewDiscovery:             func() server.Discovery { return discovery.New() },
			Notifications:            func(s domain.Store) server.Subscriber { return &notify.Subscriber{Store: s} },
			CeremonyOrigins:          wire.CeremonyOrigins,
			DismissMaintenanceNotice: wire.DismissMaintenanceNotice,
			TokenSettings:            oidc.New().TokenSettings,
			PreviewRequest:           wire.PreviewRequest, Preview: wire.Preview,
		},
		SignedIn: func(_ string, err error) { a.signed <- err }, OpenURL: func(string) error { return nil }}
	change(&o)
	h, err := Start(context.Background(), o)
	if err != nil {
		t.Fatal(err)
	}
	a.Host, a.boot = h, h.Bootstrap()
	t.Cleanup(func() { h.Close() })
	status, header, body := a.send("GET", "/", "", http.Header{loopback.BootHeader: {a.boot.Boot}, "Sec-Fetch-Site": {"none"}, "Sec-Fetch-Dest": {"document"}})
	if status != 200 || body != "shell" && !strings.Contains(body, `data-theme="light"`) {
		t.Fatalf("the page: %d %q", status, body)
	}
	a.cookie, _, _ = strings.Cut(header.Get("Set-Cookie"), ";")
	return a
}

func (a *app) addr() (dial, host string) {
	host = strings.TrimPrefix(a.boot.Origin, "http://")
	return "127.0.0.1" + host[strings.LastIndex(host, ":"):], host
}

func (a *app) send(method, path, body string, h http.Header) (int, http.Header, string) {
	a.t.Helper()
	dial, host := a.addr()
	r, _ := http.NewRequest(method, "http://"+dial+path, strings.NewReader(body))
	r.Header, r.Host = h, host
	resp, err := http.DefaultTransport.RoundTrip(r)
	if err != nil {
		a.t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, resp.Header, string(b)
}

func (a *app) header() http.Header {
	return http.Header{"Origin": {a.boot.Origin}, "Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Dest": {"empty"},
		"Cookie": {a.cookie}, loopback.TokenHeader: {a.boot.Token}}
}

func (a *app) want(status int, path string) string {
	a.t.Helper()
	got, _, body := a.send("GET", path, "", a.header())
	if got != status {
		a.t.Fatalf("%s: %d %q, want %d", path, got, body, status)
	}
	return body
}

func (a *app) call(status int, command string, args map[string]string) (v map[string]any) {
	a.t.Helper()
	b, _ := json.Marshal(map[string]any{"command": command, "args": args})
	got, _, body := a.send("POST", "/_host/invoke", string(b), a.header())
	if got != status {
		a.t.Fatalf("%s: %d %q, want %d", command, got, body, status)
	}
	if strings.Contains(body, "sf-session") || strings.Contains(body, "refresh-") {
		a.t.Errorf("%s gives the page a token", command)
	}
	json.Unmarshal([]byte(body), &v)
	return v
}

// browser follows the provider's redirect up to the callback address.
func (a *app) browser(authURL string) string {
	a.t.Helper()
	c := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := c.Get(authURL)
	if err != nil {
		a.t.Fatal(err)
	}
	resp.Body.Close()
	return resp.Header.Get("Location")
}

const (
	messages = "/forts/default/api/sharkfin/api/v1/messages?limit=2"
	system   = "workfort://auth/callback"
)

func (a *app) signIn(f *testfort.Fort, fort string) {
	a.t.Helper()
	got := a.call(200, "start_fort_login", map[string]string{"fort": fort, "fortUrl": f.URL, "redirectUri": system})
	a.call(200, "complete_oidc_callback", map[string]string{"fort": fort, "callbackUrl": a.browser(got["auth_url"].(string))})
}

func (a *app) authenticated(fort string) bool {
	a.t.Helper()
	return a.call(200, "check_oidc_session", map[string]string{"fort": fort})["authenticated"] == true
}

func TestSignIn(t *testing.T) {
	var log bytes.Buffer
	var mu sync.Mutex
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(writer(func(p []byte) { mu.Lock(); log.Write(p); mu.Unlock() }), nil)))
	defer slog.SetDefault(old)

	f, db := testfort.New(t), filepath.Join(t.TempDir(), "scope.db")
	a := launch(t, db)
	if a.authenticated("default") {
		t.Fatal("signed in at the first launch")
	}
	a.want(401, messages)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	redirect := "http://" + ln.Addr().String() + "/auth/callback"
	ln.Close()
	login := a.call(200, "start_fort_login", map[string]string{"fort": "default", "fortUrl": f.URL, "redirectUri": redirect})
	u, _ := url.Parse(login["auth_url"].(string))
	if q := u.Query(); q.Get("code_challenge_method") != "S256" || q.Get("nonce") == "" || q.Get("state") != login["state"] || q.Get("code_challenge") == "" {
		t.Errorf("authorization request: %v", q)
	}
	get := func(u string) int {
		resp, err := http.Get(u)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		return resp.StatusCode
	}
	for _, bad := range []string{"?code=x&state=wrong", "?code=x"} {
		if got := get(redirect + bad); got != 400 {
			t.Errorf("callback %s: %d", bad, got)
		}
	}
	if f.Exchanged() != 0 {
		t.Error("a code was exchanged for a wrong state")
	}
	if got := get(a.browser(login["auth_url"].(string))); got != 200 {
		t.Fatalf("callback: %d", got)
	}
	select {
	case err := <-a.signed:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("no sign-in within 10 s")
	}
	proxied := func() {
		t.Helper()
		f.Take()
		a.want(200, messages)
		if got := f.Take(); len(got) != 1 || !strings.HasPrefix(got[0].Bearer, "sf-session-") || got[0].Cookie != "" || got[0].Leaked {
			t.Fatalf("the backend saw %+v", got)
		}
	}
	proxied()
	if s := a.want(200, "/api/session"); !strings.Contains(s, `"role":"admin"`) {
		t.Errorf("session: %s", s)
	}

	// The next launch has the session, and the last one's secrets are worthless.
	stale := a.header()
	a.Close()
	a = launch(t, db)
	stale.Set("Origin", a.boot.Origin)
	if got, _, _ := a.send("GET", messages, "", stale); got != 401 {
		t.Errorf("the last launch's secrets: %d", got)
	}
	if !a.authenticated("default") {
		t.Fatal("signed out by a restart")
	}
	proxied()

	// Revoked at the fort.
	f.Revoke()
	f.Take()
	a.want(401, messages)
	if a.authenticated("default") {
		t.Error("revoked, but still signed in")
	}
	f.Take()
	a.want(401, messages)
	for _, r := range f.Take() {
		if r.Bearer != "" {
			t.Errorf("the revoked token was sent again: %+v", r)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	for _, secret := range []string{a.boot.Boot, a.boot.Token, a.cookie, "sf-session-", "refresh-", "code=", "code-1"} {
		if strings.Contains(log.String(), secret) {
			t.Errorf("the log holds a secret (%.12s…)", secret)
		}
	}
}

type writer func([]byte)

func (w writer) Write(p []byte) (int, error) { w(p); return len(p), nil }

// TestSignInWithHostName: the sign-in form takes an address without a scheme.
func TestSignInWithHostName(t *testing.T) {
	f := testfort.New(t)
	up, _ := url.Parse(f.URL)
	front := httptest.NewTLSServer(httputil.NewSingleHostReverseProxy(up))
	defer front.Close()
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: front.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("WORKFORT_CA_BUNDLE", ca)
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"))

	address := front.Listener.Addr().String()
	for _, bad := range []string{"", "user:pass@" + address, address + "?q=1", address + "#a", "ftp://" + address} {
		a.call(422, "start_fort_login", map[string]string{"fort": "default", "fortUrl": bad, "redirectUri": system})
	}
	for fort, entered := range map[string]string{"bare": address, "slash": " " + address + "/ ", "https": front.URL, "loopback": f.URL} {
		login := a.call(200, "start_fort_login", map[string]string{"fort": fort, "fortUrl": entered, "redirectUri": system})
		a.call(200, "complete_oidc_callback", map[string]string{"fort": fort, "callbackUrl": a.browser(login["auth_url"].(string))})
		want := front.URL
		if fort == "loopback" {
			want = f.URL
		}
		s, err := a.db.OIDCSession(context.Background(), fort)
		if err != nil || s == nil || s.PylonURL != want {
			t.Errorf("%s: %v, want the fort at %s", fort, err, want)
		}
		if !a.authenticated(fort) {
			t.Errorf("%s: not signed in", fort)
		}
	}
}

// TestPlainHTTPFort: a fort on http on another machine is signed in to once the user
// agreed, and stays signed in after a restart, with the redirects of desktop and Android.
func TestPlainHTTPFort(t *testing.T) {
	for _, name := range []string{"loopback", "system"} {
		t.Run(name, func(t *testing.T) {
			f, db := testfort.New(t), filepath.Join(t.TempDir(), "scope.db")
			f.Elsewhere(t)
			f.TokenLife = time.Minute // always due for a refresh
			a := launch(t, db)
			redirect := system
			if name == "loopback" {
				ln, err := net.Listen("tcp", "127.0.0.1:0")
				if err != nil {
					t.Fatal(err)
				}
				redirect = "http://" + ln.Addr().String() + "/auth/callback"
				ln.Close()
			}
			start := func(entered string, agreed bool) (v map[string]any) {
				t.Helper()
				b, _ := json.Marshal(map[string]any{"command": "start_fort_login", "args": map[string]any{"fort": "default", "fortUrl": entered, "redirectUri": redirect, "allowInsecureHttp": agreed}})
				status, _, body := a.send("POST", "/_host/invoke", string(b), a.header())
				if json.Unmarshal([]byte(body), &v); status != 200 {
					t.Fatalf("%s: %d %s", entered, status, body)
				}
				return v
			}

			host := strings.TrimPrefix(f.URL, "http://")
			for _, entered := range []string{f.URL, host} {
				got := start(entered, false)
				if got["status"] != "http_fallback_required" || got["http_url"] != f.URL || got["https_url"] != "https://"+host || got["reason"] == "" || got["auth_url"] != nil {
					t.Errorf("%s without consent: %v", entered, got)
				}
			}
			for _, asked := range f.Asked() {
				if asked != "GET /api/discovery" {
					t.Errorf("before the consent: %s", asked)
				}
			}
			a.call(422, "complete_oidc_callback", map[string]string{"fort": "default", "callbackUrl": system + "?code=x&state=y"}) // none began

			got := start(f.URL, true)
			if got["status"] != "ready" {
				t.Fatalf("with consent: %v", got)
			}
			callback := a.browser(got["auth_url"].(string))
			if name == "system" {
				a.call(200, "complete_oidc_callback", map[string]string{"fort": "default", "callbackUrl": callback})
			} else {
				resp, err := http.Get(callback)
				if err != nil {
					t.Fatal(err)
				}
				resp.Body.Close()
				select {
				case err := <-a.signed:
					if err != nil {
						t.Fatal(err)
					}
				case <-time.After(10 * time.Second):
					t.Fatal("no sign-in within 10 s")
				}
			}

			a.Close()
			before := f.Exchanged() // while no host runs: the next one's own work may refresh at once
			a = launch(t, db)
			if !a.authenticated("default") {
				t.Fatal("not signed in after a restart")
			}
			if token := a.account.Token(context.Background(), "default", nil); token == "" || f.Exchanged() <= before {
				t.Errorf("not refreshed: %d exchanges, then %d", before, f.Exchanged())
			}
			a.want(200, messages)
		})
	}
}

func TestWrongStateEndsTheAttempt(t *testing.T) {
	f, a := testfort.New(t), launch(t, filepath.Join(t.TempDir(), "scope.db"))
	login := a.call(200, "start_fort_login", map[string]string{"fort": "m", "fortUrl": f.URL, "redirectUri": system})
	good := a.browser(login["auth_url"].(string))
	a.call(422, "complete_oidc_callback", map[string]string{"fort": "m", "callbackUrl": system + "?code=x&state=no"})
	a.call(422, "complete_oidc_callback", map[string]string{"fort": "m", "callbackUrl": good})
	if f.Exchanged() != 0 || a.authenticated("m") {
		t.Error("a sign-in with a wrong state went on")
	}
	for _, redirect := range []string{"http://192.0.2.1:80/x", "https://evil.example/", "workfort://other"} {
		a.call(422, "start_fort_login", map[string]string{"fort": "m", "fortUrl": f.URL, "redirectUri": redirect})
	}
	a.call(422, "open_external_url", map[string]string{"url": "file:///etc/passwd"})
	a.call(200, "open_external_url", map[string]string{"url": "https://example.com"})
	a.call(403, "sudo_approval_answer", nil)
}

// TestShellPreferences: the origin changes with each launch, and with it the page's own storage.
func TestShellPreferences(t *testing.T) {
	db := filepath.Join(t.TempDir(), "scope.db")
	a := launch(t, db)
	if !slices.Contains(a.boot.Capabilities, "get_shell_preferences") || !slices.Contains(a.boot.Capabilities, "set_shell_preferences") {
		t.Fatalf("native code is not told of them: %v", a.boot.Capabilities)
	}
	set := func(status int, changes string) {
		t.Helper()
		got, _, body := a.send("POST", "/_host/invoke", `{"command":"set_shell_preferences","args":{"changes":`+changes+`}}`, a.header())
		if got != status {
			t.Fatalf("%.80s: %d %q, want %d", changes, got, body, status)
		}
	}
	want := func(want map[string]any) {
		t.Helper()
		if got := a.call(200, "get_shell_preferences", nil)["preferences"]; !reflect.DeepEqual(got, want) {
			t.Fatalf("got %v, want %v", got, want)
		}
	}
	want(map[string]any{})
	set(200, `{"wf-theme":"light","wf-clock":"h23","wf-handedness":"left"}`)
	set(200, `{"wf-clock":"h12","wf-handedness":null}`)
	set(422, `{"wf-theme":"dark","big":"`+strings.Repeat("x", 256<<10+1)+`"}`)
	set(422, `{"":"x"}`)
	set(422, `{"wf-theme":1}`)

	origin := a.boot.Origin
	a.Close()
	a = launch(t, db)
	if a.boot.Origin == origin {
		t.Fatal("the same origin again")
	}
	want(map[string]any{"wf-theme": "light", "wf-clock": "h12"})

	// The first page of a launch and every later one come in the saved look.
	a.Close()
	a = launchWith(t, db, func(o *Options) {
		o.Web = fstest.MapFS{"index.html": {Data: []byte(`<html data-theme="dark" data-void-theme="aurora">`)}}
	})
	const look = `<html data-theme="light" data-void-theme="paper">`
	set(200, `{"wf-void-theme":"{\"theme\":\"paper\"}"}`)
	for _, path := range []string{"/", "/forts/default/chat"} {
		if got := a.want(200, path); got != look {
			t.Errorf("%s: %s", path, got)
		}
	}

	h := a.header()
	h.Del(loopback.TokenHeader)
	if got, _, _ := a.send("POST", "/_host/invoke", `{"command":"get_shell_preferences"}`, h); got != 401 {
		t.Errorf("without the page token: %d", got)
	}
}

func TestTwoForts(t *testing.T) {
	one, two, a := testfort.New(t), testfort.New(t), launch(t, filepath.Join(t.TempDir(), "scope.db"))
	a.signIn(one, "default")
	other := strings.Replace(messages, "default", "two", 1)
	a.want(401, other)
	if got := two.Take(); len(got) != 0 {
		t.Errorf("fort two was asked without a sign-in: %+v", got)
	}
	// Sessions of both have distinct names: two counts further.
	two.SignIn("x")
	a.signIn(two, "two")
	one.Take()
	two.Take()
	a.want(200, messages)
	a.want(200, other)
	if a, b := one.Take(), two.Take(); len(a) != 1 || len(b) != 1 {
		t.Errorf("one saw %+v, two saw %+v", a, b)
	}
	a.want(502, "/forts/default/api/hosted/x")

	a.call(200, "oidc_logout", map[string]string{"fort": "default"})
	a.want(401, messages)
	a.want(200, other)
	if a.authenticated("default") || !a.authenticated("two") {
		t.Error("the sign-out took the wrong fort")
	}
}

func TestRefresh(t *testing.T) {
	f, a := testfort.New(t), launch(t, filepath.Join(t.TempDir(), "scope.db"))
	f.TokenLife = 30 * time.Second // so it is due at once
	a.signIn(f, "default")
	before, _ := a.db.OIDCSession(context.Background(), "default")
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() { defer wg.Done(); a.account.Token(context.Background(), "default", nil) }()
	}
	wg.Wait()
	after, _ := a.db.OIDCSession(context.Background(), "default")
	if before.OIDCToken == after.OIDCToken || before.OIDCRefreshToken == after.OIDCRefreshToken || after.OIDCRefreshToken == "" {
		t.Error("not refreshed")
	}
	if after.SessionToken != before.SessionToken {
		t.Error("the refresh changed the session")
	}
	f.Revoke()
	n := f.Exchanged()
	for range 3 {
		a.account.Token(context.Background(), "default", nil)
	}
	if got := f.Exchanged() - n; got != 1 {
		t.Errorf("%d tries with a refused refresh token, want 1", got)
	}
}

func TestLiveThroughLoopback(t *testing.T) {
	f, a := testfort.New(t), launch(t, filepath.Join(t.TempDir(), "scope.db"))
	a.signIn(f, "default")
	dial, host := a.addr()
	open := func(path string, protocols ...string) (*websocket.Conn, error) {
		h := a.header()
		h.Del(loopback.TokenHeader)
		h.Set("Host", host)
		d := websocket.Dialer{Subprotocols: protocols, HandshakeTimeout: 10 * time.Second}
		c, _, err := d.Dial("ws://"+dial+path, h)
		if err == nil {
			c.SetReadDeadline(time.Now().Add(15 * time.Second))
			t.Cleanup(func() { c.Close() })
		}
		return c, err
	}
	token := []string{loopback.Protocol, loopback.TokenProtocol + a.boot.Token}
	if _, err := open("/ws/shell"); err == nil {
		t.Error("a WebSocket opened with the cookie alone")
	}
	c, err := open("/forts/default/ws/sharkfin/api/v1/ws", token...)
	if err != nil {
		t.Fatal(err)
	}
	c.WriteMessage(websocket.TextMessage, []byte("hi"))
	if _, b, err := c.ReadMessage(); err != nil || string(b) != "hi" {
		t.Errorf("proxied WebSocket: %q %v", b, err)
	}
	shell, err := open("/ws/shell", token...)
	if err != nil {
		t.Fatal(err)
	}
	a.hear(shell, "service_badges") // from here on it hears of every change: see live
	for end := time.Now().Add(15 * time.Second); f.Notify(`{"type":"ping"}`) == 0; time.Sleep(50 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("no notification stream within 15 s")
		}
	}
	f.Notify(`{"title":"Live","id":"1"}`)
	for {
		_, b, err := shell.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(b), `"Live"`) {
			break
		}
	}
	// The user of this machine has the bell and the levels, signed in or not.
	a.call(200, "oidc_logout", map[string]string{"fort": "default"})
	if s := a.want(200, "/api/notifications"); !strings.Contains(s, `"Live"`) {
		t.Errorf("the bell: %s", s)
	}
	h := a.header()
	h.Set("Content-Type", "application/json")
	if got, _, body := a.send("PUT", "/api/preferences/sharkfin", `{"level":"mute"}`, h); got != 200 {
		t.Errorf("a level: %d %q", got, body)
	}
	if s := a.want(200, "/api/preferences/sharkfin"); !strings.Contains(s, `"mute"`) {
		t.Errorf("the level: %s", s)
	}
	for _, r := range f.Take() {
		if r.Leaked || r.Cookie != "" {
			t.Errorf("a loopback secret reached the fort: %+v", r)
		}
	}
	a.Close()
	for err = nil; err == nil; { // what was sent before the end
		_, _, err = shell.ReadMessage()
	}
	if timeout, ok := err.(net.Error); ok && timeout.Timeout() {
		t.Error("the shell's WebSocket outlived the host")
	}
}

// TestSignInWhilePageLoads: a sign-in or -out waits for nothing that waits for it.
func TestSignInWhilePageLoads(t *testing.T) {
	f, a := testfort.New(t), launch(t, filepath.Join(t.TempDir(), "scope.db"))
	f.TokenLife = 30 * time.Second // every use refreshes
	stop, done := make(chan struct{}), make(chan struct{})
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
					a.send("GET", "/api/services", "", a.header())
				}
			}
		}()
	}
	go func() {
		defer close(done)
		for range 10 {
			a.signIn(f, "default")
			a.authenticated("default")
			a.call(200, "oidc_logout", map[string]string{"fort": "default"})
		}
		close(stop)
		wg.Wait()
	}()
	select {
	case <-done:
	case <-time.After(30 * time.Second):
		t.Fatal("stuck")
	}
}

// TestSignInWithoutPylon: one that an old version of the app stored.
func TestSignInWithoutPylon(t *testing.T) {
	f, a := testfort.New(t), launch(t, filepath.Join(t.TempDir(), "scope.db"))
	f.SignIn("old")
	if err := a.db.UpsertOIDCSession(context.Background(), domain.OIDCSession{FortName: "old", ServerURL: f.URL + "/sf", SessionToken: "sf-old"}); err != nil {
		t.Fatal(err)
	}
	a.want(200, strings.Replace(messages, "default", "old", 1))
}
