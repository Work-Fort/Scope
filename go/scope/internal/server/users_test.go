// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/discovery"
	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
)

// world is a server with Alice and Bob signed in.
type world struct {
	t          *testing.T
	f          *testfort.Fort
	auth       *CookieAuth
	s          *Server
	url        string
	alice, bob string
}

func newWorld(t *testing.T, check time.Duration) *world {
	f, a, s := setup(t)
	s.SessionCheck = check
	srv := httptest.NewServer(s)
	t.Cleanup(func() { s.users.close(); srv.Close() })
	return &world{t, f, a, s, srv.URL, f.SignIn("alice"), f.SignIn("bob")}
}

func (w *world) dial(cookie, origin string) (*websocket.Conn, int) {
	w.t.Helper()
	h := http.Header{}
	for k, v := range map[string]string{"Cookie": cookie, "Origin": origin} {
		if v != "" {
			h.Set(k, v)
		}
	}
	c, resp, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(w.url, "http")+"/ws/shell", h)
	if resp == nil {
		w.t.Fatal(err)
	}
	if err != nil {
		return nil, resp.StatusCode
	}
	w.t.Cleanup(func() { c.Close() })
	c.SetReadDeadline(time.Now().Add(10 * time.Second))
	return c, resp.StatusCode
}

func (w *world) shell(cookie string) *websocket.Conn {
	w.t.Helper()
	c, status := w.dial(cookie, w.url)
	if c == nil {
		w.t.Fatalf("shell: %d", status)
	}
	w.next(c, "services_changed")
	w.next(c, "service_badges")
	return c
}

func (w *world) next(c *websocket.Conn, kind string) any {
	w.t.Helper()
	var m struct {
		Type string
		Data any
	}
	if err := c.ReadJSON(&m); err != nil || m.Type != kind {
		w.t.Fatalf("got %+v, %v, want %s", m, err, kind)
	}
	return m.Data
}

// closed: nothing more comes, and the server closed it.
func (w *world) closed(c *websocket.Conn) {
	w.t.Helper()
	if _, b, err := c.ReadMessage(); err == nil {
		w.t.Errorf("a frame after the end: %s", b)
	} else if !websocket.IsCloseError(err, websocket.CloseNoStatusReceived) {
		w.t.Errorf("not closed: %v", err)
	}
}

func (w *world) quiet(c *websocket.Conn) {
	w.t.Helper()
	c.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
	if _, b, err := c.ReadMessage(); err == nil {
		w.t.Errorf("an event of someone else: %s", b)
	} else if e, ok := err.(net.Error); !ok || !e.Timeout() {
		w.t.Errorf("not open any more: %v", err)
	}
}

func (w *world) eventually(what string, f func() bool) {
	w.t.Helper()
	for end := time.Now().Add(10 * time.Second); !f(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			w.t.Fatalf("never: %s", what)
		}
	}
}

func (w *world) streams(name string, n int) {
	w.t.Helper()
	w.eventually("streams of "+name, func() bool { return len(w.f.Streams(name)) == n })
}

func (w *world) ask(method, path, cookie, body string) (int, map[string]any) {
	w.t.Helper()
	r, _ := http.NewRequest(method, w.url+path, strings.NewReader(body))
	r.Header = http.Header{"Cookie": {cookie}, "Origin": {w.url}, "Content-Type": {"application/json"}}
	resp, err := http.DefaultClient.Do(r)
	if err != nil {
		w.t.Fatal(err)
	}
	defer resp.Body.Close()
	var v map[string]any
	json.NewDecoder(resp.Body).Decode(&v)
	return resp.StatusCode, v
}

var userRoutes = [][2]string{{"GET", "/api/notifications"}, {"POST", "/api/notifications/read"}, {"POST", "/api/notifications/1/read"},
	{"GET", "/api/preferences/sharkfin"}, {"PUT", "/api/preferences/sharkfin"}, {"GET", "/api/shell-preferences"}, {"PATCH", "/api/shell-preferences"}}

func (w *world) refused(cookie string, want int) {
	w.t.Helper()
	for _, x := range userRoutes {
		if got, _ := w.ask(x[0], x[1], cookie, "{}"); got != want {
			w.t.Errorf("%s %s: %d, want %d", x[0], x[1], got, want)
		}
	}
	if c, got := w.dial(cookie, w.url); c != nil || got != want {
		w.t.Errorf("/ws/shell: %d, want %d", got, want)
	}
}

func (w *world) onlyAliceEnded(bob *websocket.Conn, alice ...*websocket.Conn) {
	w.t.Helper()
	for _, c := range alice {
		w.closed(c)
	}
	w.streams("alice", 0)
	if w.f.NotifyUser("bob", `{"title":"still here","id":"9"}`) != 1 {
		w.t.Error("Bob's stream ended too")
	}
	if n := w.next(bob, "notification").(map[string]any); n["title"] != "still here" {
		w.t.Errorf("Bob got %v", n)
	}
	w.refused(w.alice, 401)
	if got, _ := w.ask("GET", "/api/notifications", w.bob, ""); got != 200 {
		w.t.Errorf("Bob: %d", got)
	}
	if h := cookie(w.alice); w.auth.Token(context.Background(), "one", h) != "" {
		w.t.Error("Alice's token outlived her session")
	}
}

func TestSessionEnds(t *testing.T) {
	for name, x := range map[string]struct {
		check time.Duration
		end   func(w *world)
	}{
		"sign-out": {time.Hour, func(w *world) {
			if got, _ := w.ask("POST", "/forts/one/api/auth/v1/sign-out", w.alice, "{}"); got != 200 {
				w.t.Errorf("sign-out: %d", got)
			}
		}},
		"revoked, found by the regular check": {20 * time.Millisecond, func(w *world) { w.f.EndSession("alice") }},
		"revoked, found by a request": {time.Hour, func(w *world) {
			w.f.EndSession("alice")
			w.ask("GET", "/api/session", w.alice, "")
		}},
		"revoked by a change at the sign-in service": {time.Hour, func(w *world) {
			w.f.EndSession("alice")
			w.ask("POST", "/forts/one/api/auth/v1/revoke-sessions", w.alice, "{}")
		}},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t, x.check)
			a1, a2, b := w.shell(w.alice), w.shell(w.alice), w.shell(w.bob)
			w.streams("alice", 1)
			w.streams("bob", 1)
			x.end(w)
			w.onlyAliceEnded(b, a1, a2)
		})
	}
}

// TestOtherSessionConnectsAgain: another session of the same user may close with an
// ended one, but is still good.
func TestOtherSessionConnectsAgain(t *testing.T) {
	w := newWorld(t, time.Hour)
	second := w.f.SignIn("alice.2")
	a, a2 := w.shell(w.alice), w.shell(second)
	w.ask("POST", "/forts/one/api/auth/v1/sign-out", w.alice, "{}")
	w.closed(a)
	w.closed(a2)
	w.shell(second)
	w.streams("alice.2", 1)
}

// TestConnectedDuringSignOut: who connects while a sign-out is under way stays, unless
// it is with the session that ends.
func TestConnectedDuringSignOut(t *testing.T) {
	for name, x := range map[string]struct {
		cookie func(w *world) string
		stays  bool
	}{
		"another session":                        {func(w *world) string { return w.f.SignIn("alice.2") }, true},
		"the ended session":                      {func(w *world) string { return w.alice }, false},
		"the ended session, with another cookie": {func(w *world) string { return w.alice + "; other=1" }, false},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t, time.Hour)
			r := httptest.NewRequest("POST", "/", nil)
			r.Header.Set("Cookie", w.alice)
			a := w.shell(w.alice)
			after := w.s.authRequest(r, "one", "/v1/sign-out")
			w.closed(a)
			c := w.shell(x.cookie(w))
			w.f.EndSession("alice")
			after()
			if !x.stays {
				w.closed(c)
				w.streams("alice", 0)
				return
			}
			w.streams("alice.2", 1)
			w.quiet(c)
		})
	}
}

func TestUnavailableSignInService(t *testing.T) {
	w := newWorld(t, 20*time.Millisecond)
	a := w.shell(w.alice)
	w.streams("alice", 1)
	w.f.Passport(false, true)
	w.closed(a)
	w.streams("alice", 0)
	w.refused(w.alice, 503)
	w.refused("", 401)
	w.f.Passport(true, true)
	w.shell(w.alice)
	w.streams("alice", 1)
}

// TestNoSharedToken: a user who gets no token has no stream, though another's
// token is at hand.
func TestNoSharedToken(t *testing.T) {
	w := newWorld(t, time.Hour)
	b := w.shell(w.bob)
	w.streams("bob", 1)
	if got := w.auth.Background(context.Background(), "one"); got != "sf-bob" {
		t.Fatalf("control: the background token is %q", got)
	}
	w.f.Passport(true, false)
	a := w.shell(w.alice)
	time.Sleep(200 * time.Millisecond)
	w.f.Notify(`{"title":"for bob","id":"1"}`)
	w.next(b, "notification")
	w.quiet(a)
	if got := w.f.Subscribers(); !slices.Equal(got, []string{"sf-bob"}) {
		t.Errorf("streams with %q", got)
	}
}

// TestServicesThatGetNoToken get no stream either.
func TestServicesThatGetNoToken(t *testing.T) {
	_, _, s := setup(t)
	path, project := "/n", "prj_1"
	svc := domain.TrackedService{Name: "x", BaseURL: "http://x", Connected: true, NotificationPath: &path}
	want := func(want map[string]string) {
		t.Helper()
		s.state("one").Discovery.(*discovery.Discovery).Set([]domain.TrackedService{svc})
		if got := s.wanted(s.main()); !reflect.DeepEqual(got, want) {
			t.Errorf("%+v: %v", svc, got)
		}
	}
	want(map[string]string{}) // found by a probe
	svc.FromPylon = true
	want(map[string]string{"x": "ws://x/n"})
	svc.ProjectID = &project
	want(map[string]string{})
}

// TestRefusedStream: the user's sessions are checked when a service refuses
// their token.
func TestRefusedStream(t *testing.T) {
	w := newWorld(t, time.Hour)
	w.f.RefuseToken("alice")
	a := w.shell(w.alice)
	w.eventually("a refused stream", func() bool { return slices.Contains(w.f.Subscribers(), "sf-alice") })
	w.f.EndSession("alice")
	w.closed(a) // at the latest when the stream is tried again
}

func TestStreamsResumeFromTheUsersOwnCursor(t *testing.T) {
	w := newWorld(t, time.Hour)
	a := w.shell(w.alice)
	w.streams("alice", 1)
	w.f.NotifyUser("alice", `{"title":"n","id":"11"}`)
	w.next(a, "notification")
	a.Close()
	w.streams("alice", 0) // nobody listens any more
	w.shell(w.alice)
	w.shell(w.bob)
	w.streams("alice", 1)
	w.streams("bob", 1)
	if a, b := w.f.Streams("alice"), w.f.Streams("bob"); a[0] != "11" || b[0] != "" {
		t.Errorf("resumed from %q and %q", a, b)
	}
}

// TestBadgeBeforeItsService: a badge that comes before the shell knows of its service is
// shown with the service. The hub passes a count on only once.
func TestBadgeBeforeItsService(t *testing.T) {
	w := newWorld(t, time.Hour)
	c := w.shell(w.alice)
	all := w.s.state("one").Services()
	w.s.hub.services("one", nil, nil)
	w.next(c, "services_changed")
	w.s.users.mu.Lock()
	var u *user
	for _, u = range w.s.users.connected {
	}
	w.s.users.mu.Unlock()
	u.hub.event(domain.NotificationEvent{Badge: &domain.Badge{Service: "sharkfin", Count: 3}})
	u.hub.event(domain.NotificationEvent{Read: &domain.NotificationsRead{ReadIDs: []int64{1}}})
	w.next(c, "notifications_read") // so the shell is past the badge, which it didn't send
	w.s.hub.services("one", all, nil)
	w.next(c, "services_changed")
	if got := w.next(c, "service_badges"); !reflect.DeepEqual(got, map[string]any{"sharkfin": 3.0}) {
		t.Errorf("badges: %v", got)
	}
}

// TestStop: nothing of a user goes on after the server, and nobody comes in.
func TestStop(t *testing.T) {
	w := newWorld(t, time.Hour)
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { w.s.Run(ctx); close(done) }()
	a := w.shell(w.alice)
	w.streams("alice", 1)
	stop()
	<-done
	w.closed(a)
	w.streams("alice", 0)
	if u, _ := w.s.users.join(domain.Owner{UserID: "x", Fort: "one"}, "c"); u != nil {
		t.Error("someone joined a stopped server")
	}
}

func TestBackgroundTokenOfAnother(t *testing.T) {
	f, a, _ := setup(t)
	ctx, alice, bob := context.Background(), cookie(f.SignIn("alice")), cookie(f.SignIn("bob"))
	a.Token(ctx, "one", alice)
	a.Token(ctx, "one", bob)
	a.SignedOut(alice)
	if got := a.Background(ctx, "one"); got != "sf-bob" {
		t.Errorf("discovery goes on with %q", got)
	}
	a.SignedOut(bob)
	if got := a.Background(ctx, "one"); got != "" {
		t.Errorf("discovery goes on with %q", got)
	}
}

func TestOrigins(t *testing.T) {
	for _, x := range []struct {
		public, host, origin, site string
		ok                         bool
	}{
		{"", "scope.example", "https://scope.example", "", true},
		{"", "scope.example:443", "https://scope.example", "same-origin", true},
		{"", "SCOPE.example", "https://scope.example", "", true},
		{"", "127.0.0.1:16100", "http://127.0.0.1:16100", "", true},
		{"", "[::1]:16100", "http://[::1]:16100", "", true},
		{"", "scope.example", "https://evil.example", "", false},
		{"", "scope.example", "https://sub.scope.example", "", false},
		{"", "scope.example", "https://scope.example.evil.example", "", false},
		{"", "scope.example", "https://scope.example@evil.example", "", false},
		{"", "scope.example", "https://scope.example:8443", "", false},
		{"", "scope.example", "https://scope.example", "same-site", false},
		{"", "scope.example", "null", "", false},
		{"", "scope.example", "", "same-origin", false},
		{"", "", "", "", false},
		{"https://scope.example/", "internal:16100", "https://scope.example", "", true},
		{"https://scope.example", "internal:16100", "http://scope.example", "", false},
		{"https://scope.example", "internal:16100", "http://internal:16100", "", false},
		{"nonsense", "scope.example", "https://scope.example", "", false},
	} {
		r := httptest.NewRequest("GET", "/ws/shell", nil)
		r.Host = x.host
		if x.origin != "" {
			r.Header.Set("Origin", x.origin)
		}
		if x.site != "" {
			r.Header.Set("Sec-Fetch-Site", x.site)
		}
		s := &Server{Options: Options{PublicOrigin: x.public}}
		if got := s.ownOrigin(r); got != x.ok {
			t.Errorf("%+v: %v", x, got)
		}
	}
	r := httptest.NewRequest("GET", "/ws/shell", nil)
	r.Host, r.Header["Origin"] = "a.example", []string{"https://a.example", "https://evil.example"}
	if (&Server{}).ownOrigin(r) {
		t.Error("two origins")
	}
}

// TestProxiedWebSocketOrigin: a WebSocket to a service opens for Scope's own
// page only. For another, the cookie isn't exchanged and no service is asked.
func TestProxiedWebSocketOrigin(t *testing.T) {
	w := newWorld(t, 0)
	w.f.Take()
	const evil = "https://evil.example"
	dial := func(path string, h http.Header) int {
		t.Helper()
		h = h.Clone()
		h.Set("Cookie", w.alice)
		c, resp, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(w.url, "http")+path, h)
		if resp == nil {
			t.Fatal(err)
		}
		if err == nil {
			defer c.Close()
			// The service is dialed after the upgrade: its echo says that it was.
			c.SetReadDeadline(time.Now().Add(10 * time.Second))
			c.WriteMessage(websocket.TextMessage, []byte("hi"))
			if _, b, err := c.ReadMessage(); err != nil || string(b) != "hi" {
				t.Errorf("%s: %q %v", path, b, err)
			}
		}
		return resp.StatusCode
	}
	before := w.f.Exchanged()
	// A service that doesn't exist answers alike: nothing was looked up.
	for _, path := range []string{"/forts/one/ws/sharkfin/api/v1/ws", "/forts/one/api/sharkfin/api/v1/ws", "/forts/one/api/auth/ws", "/forts/one/ws/none/ws"} {
		for _, h := range []http.Header{
			{},
			{"Sec-Fetch-Site": {"same-origin"}},
			{"Origin": {evil}},
			{"Origin": {evil}, "Sec-Fetch-Site": {"same-origin"}},
			{"Origin": {"null"}},
			{"Origin": {"http://127.0.0.1:1"}},
			{"Origin": {w.url}, "Sec-Fetch-Site": {"same-site"}},
			{"Origin": {w.url}, "Sec-Fetch-Site": {"cross-site"}},
			{"Origin": {w.url, evil}},
		} {
			if got := dial(path, h); got != 403 {
				t.Errorf("%s with %v: %d", path, h, got)
			}
		}
	}
	if n, seen := w.f.Exchanged()-before, w.f.Take(); n != 0 || len(seen) != 0 {
		t.Errorf("%d token exchanges, and the services saw %+v", n, seen)
	}
	for _, path := range []string{"/forts/one/ws/sharkfin/api/v1/ws", "/forts/one/api/sharkfin/api/v1/ws"} {
		for _, h := range []http.Header{{"Origin": {w.url}}, {"Origin": {w.url}, "Sec-Fetch-Site": {"same-origin"}}} {
			if got := dial(path, h); got != 101 {
				t.Errorf("%s with %v: %d", path, h, got)
			}
			if seen := w.f.Take(); len(seen) != 1 || seen[0].Bearer != "sf-alice" {
				t.Errorf("%s: the service saw %+v", path, seen)
			}
		}
	}
}
