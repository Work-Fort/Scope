// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/discovery"
	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/notify"
	"github.com/Work-Fort/Scope/go/scope/internal/oidc"
	"github.com/Work-Fort/Scope/go/scope/internal/passport"
	"github.com/Work-Fort/Scope/go/scope/internal/proxy"
	"github.com/Work-Fort/Scope/go/scope/internal/store"
	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// testPorts has the real adapters.
var testPorts = Ports{
	Proxy:                    proxy.New(proxy.DefaultLimits),
	NewDiscovery:             func() Discovery { return discovery.New() },
	Notifications:            func(s domain.Store) Subscriber { return &notify.Subscriber{Store: s} },
	CeremonyOrigins:          wire.CeremonyOrigins,
	DismissMaintenanceNotice: wire.DismissMaintenanceNotice,
	TokenSettings:            oidc.New().TokenSettings,
	PreviewRequest:           wire.PreviewRequest, Preview: wire.Preview,
}

func setup(t *testing.T) (*testfort.Fort, *CookieAuth, *Server) {
	f := testfort.New(t)
	db, err := store.Open(context.Background(), ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	for _, name := range []string{"one", "two"} {
		if err := db.UpsertFort(context.Background(), domain.Fort{Name: name, Pylon: &f.URL}); err != nil {
			t.Fatal(err)
		}
	}
	a := NewCookieAuth("one", f.URL+"/passport", passport.New())
	s := New(Options{Ports: testPorts, Store: db, Auth: a, Fort: "one", Web: fstest.MapFS{"index.html": {Data: []byte("shell")}}})
	s.refresh(context.Background(), "one", "")
	return f, a, s
}

func cookie(c string) http.Header { return http.Header{"Cookie": {c}} }

func ask(s *Server, method, path string, h http.Header, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if h != nil {
		r.Header = h
	}
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	return w
}

const messages = "/forts/one/api/sharkfin/api/v1/messages"

// TestRevokedSession: a token that Scope still holds ends with its session.
func TestRevokedSession(t *testing.T) {
	f, a, s := setup(t)
	now := time.Now()
	a.now = func() time.Time { return now }
	good := cookie(f.SignIn("alice"))
	if w := ask(s, "GET", messages, good, ""); w.Code != 200 {
		t.Fatalf("control: %d", w.Code)
	}
	if a.Background(context.Background(), "one") == "" {
		t.Fatal("control: no background token")
	}
	f.Revoke()
	if w := ask(s, "GET", messages, good, ""); w.Code != 401 {
		t.Errorf("right after the revocation: %d", w.Code)
	}
	now = now.Add(recheckAfter)
	f.Take()
	if w := ask(s, "GET", messages, good, ""); w.Code != 401 {
		t.Errorf("a minute later: %d", w.Code)
	}
	if got := f.Take(); len(got) != 1 || got[0].Bearer != "" {
		t.Errorf("the revoked token was still sent: %+v", got)
	}
	if a.Background(context.Background(), "one") != "" {
		t.Error("the background goes on with a revoked token")
	}
}

func TestSignOutEndsTheToken(t *testing.T) {
	f, a, s := setup(t)
	good := cookie(f.SignIn("alice"))
	ask(s, "GET", messages, good, "")
	f.Revoke()
	if w := ask(s, "GET", "/api/session", good, ""); !strings.Contains(w.Body.String(), "false") {
		t.Fatalf("session: %s", w.Body)
	}
	if len(a.sessions) != 0 || a.background.jwt != "" {
		t.Error("the token outlived the session check that found it revoked")
	}
}

func TestExpiredToken(t *testing.T) {
	f, a, _ := setup(t)
	now := time.Now()
	a.now = func() time.Time { return now }
	good := cookie(f.SignIn("alice"))
	if a.Token(context.Background(), "one", good) == "" {
		t.Fatal("control")
	}
	f.Close() // Passport is unreachable: a fresh token is kept, an old one isn't
	now = now.Add(2 * time.Minute)
	if a.Token(context.Background(), "one", good) == "" {
		t.Error("an outage of Passport signed the user out")
	}
	now = now.Add(tokenLifetime)
	if a.Token(context.Background(), "one", good) != "" {
		t.Error("an expired token is still given out")
	}
}

// TestNothingCrossesForts: the web server is signed in to one fort only.
func TestNothingCrossesForts(t *testing.T) {
	f, a, s := setup(t)
	ctx, good := context.Background(), cookie(f.SignIn("alice"))
	if a.Token(ctx, "one", good) == "" {
		t.Fatal("control")
	}
	svc := domain.TrackedService{Name: "sharkfin", FromPylon: true}
	if _, err := a.Session(ctx, "two", good); err == nil || a.Token(ctx, "two", good)+a.ServiceToken(ctx, "two", svc, good)+a.Background(ctx, "two")+a.SignIn("two") != "" {
		t.Error("fort two gets something of fort one")
	}
	prj := "p"
	for what, other := range map[string]domain.TrackedService{"hosted": {FromPylon: true, ProjectID: &prj}, "probed": {}} {
		if a.ServiceToken(ctx, "one", other, good) != "" {
			t.Errorf("a %s service gets the user's token", what)
		}
	}
	f.Take()
	for _, p := range []string{"sharkfin/x", "auth/v1/token", "services", "session", "theme", "ceremony-origins"} {
		if w := ask(s, "GET", "/forts/two/api/"+p, good, ""); strings.Contains(w.Body.String(), "sf-alice") || strings.Contains(w.Body.String(), "true}") {
			t.Errorf("%s of fort two: %d %s", p, w.Code, w.Body)
		}
	}
	for _, r := range f.Take() {
		if r.Bearer+r.Cookie != "" {
			t.Errorf("credentials reached fort two: %+v", r)
		}
	}
}

func TestOneExchangeForManyRequests(t *testing.T) {
	f, a, _ := setup(t)
	good := cookie(f.SignIn("alice"))
	var wg sync.WaitGroup
	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if a.Token(context.Background(), "one", good) != "sf-alice" {
				t.Error("no token")
			}
		}()
	}
	wg.Wait()
	for i := range 3 {
		a.insert([32]byte{byte(i)}, cachedToken{jwt: "x", expiry: time.Now()}, time.Now())
	}
	a.Token(context.Background(), "one", cookie(f.SignIn("bob")))
	if len(a.sessions) != 2 {
		t.Errorf("%d sessions kept, want the two that are fresh", len(a.sessions))
	}
}

func TestOwnPageOnly(t *testing.T) {
	f, _, s := setup(t)
	for name, h := range map[string]http.Header{
		"a form":       {"Content-Type": {"text/plain"}},
		"another site": {"Content-Type": {"application/json"}, "Sec-Fetch-Site": {"same-site"}},
	} {
		if w := ask(s, "POST", "/forts/one/api/apps/launch", h, "{}"); w.Code != 403 {
			t.Errorf("%s launched an app: %d", name, w.Code)
		}
	}
	for _, p := range []string{"/forts/one/api/sharkfin/../admin", "/forts/one/api/sharkfin/%2e%2E/x"} {
		r := httptest.NewRequest("GET", "/", nil)
		r.URL.Path, r.URL.RawPath = strings.ReplaceAll(strings.ReplaceAll(p, "%2e", "."), "%2E", "."), p
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != 400 {
			t.Errorf("%s: %d", p, w.Code)
		}
	}
	if w := ask(s, "PUT", "/api/preferences/x", http.Header{"Content-Type": {"text/plain"}, "Cookie": {f.SignIn("alice")}, "Sec-Fetch-Site": {"same-origin"}}, `{"level":"mute"}`); w.Code != 415 {
		t.Errorf("a preference from a form: %d", w.Code)
	}
}

func TestMetricsAddr(t *testing.T) {
	for _, x := range []struct {
		args      []string
		env, want string
	}{
		{nil, "", ""}, {nil, " :1 ", ":1"}, {[]string{"--metrics-listen-addr", ":2"}, ":1", ":2"}, {[]string{"--metrics-listen-addr=:3"}, "", ":3"},
	} {
		if got := MetricsAddr(x.args, x.env); got != x.want {
			t.Errorf("%v, %q: %q", x.args, x.env, got)
		}
	}
}

// found is a look at a fort that is over.
type found struct {
	Discovery
	services []domain.TrackedService
}

func (f found) Services() []domain.TrackedService { return f.services }

// TestServiceNames: a service that is down isn't taken for one that the fort doesn't have.
func TestServiceNames(t *testing.T) {
	_, _, s := setup(t)
	ctx, path, project := context.Background(), "/v1/notifications/subscribe", "prj_1"
	up := domain.TrackedService{Name: "flow", BaseURL: "https://fort.example/flow", FromPylon: true, Connected: true, NotificationPath: &path}
	down, hosted := up, up
	down.Connected, down.NotificationPath = false, nil // it said neither
	hosted.Name, hosted.ProjectID = "app", &project
	for _, c := range []struct {
		flow    domain.TrackedService
		streams int
	}{{up, 1}, {down, 0}} {
		s.state(s.main()).Discovery = found{services: []domain.TrackedService{c.flow, hosted}}
		if got := s.NotificationServices(ctx, s.main()); got == nil || len(got) != c.streams {
			t.Errorf("streams: %v", got)
		}
		if got := s.ServiceNames(ctx, s.main()); len(got) != 1 || got[0] != "flow" {
			t.Errorf("names: %v", got)
		}
	}
}

// TestWSPath: only what the fort's own service advertises is dialled.
func TestWSPath(t *testing.T) {
	_, _, s := setup(t)
	project := "prj_1"
	own := domain.TrackedService{Name: "replicator", BaseURL: "https://fort.example/replicator", FromPylon: true, Connected: true,
		WSPaths: []string{"/v1/events", "/v1/bridge"}}
	hosted, other, without := own, own, own
	hosted.ProjectID, other.Name, without.WSPaths = &project, "flow", nil
	for name, c := range map[string]struct {
		services []domain.TrackedService
		want     string
	}{
		"advertised":        {[]domain.TrackedService{hosted, other, own}, "/v1/bridge"},
		"not advertised":    {[]domain.TrackedService{without}, ""},
		"a hosted app's":    {[]domain.TrackedService{hosted}, ""},
		"another service's": {[]domain.TrackedService{other}, ""},
	} {
		s.state(s.main()).Discovery = found{services: c.services}
		if got := s.WSPath(t.Context(), s.main(), "replicator", "/bridge"); got != c.want {
			t.Errorf("%s: %q", name, got)
		}
	}
}
