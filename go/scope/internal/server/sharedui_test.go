// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

var buildA, buildB = strings.Repeat("a", 64), strings.Repeat("b", 64)

const sharedUIPath = "/forts/one/api/shared-ui"

// sharedUIPylon is a Pylon with one build; it says what it was asked.
func sharedUIPylon(t *testing.T, build string) (url string, seen *[]*http.Request) {
	seen = &[]*http.Request{}
	pylon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		*seen = append(*seen, r)
		h := w.Header()
		// What an unsafe Pylon might say; Scope has its own.
		h.Set("Cache-Control", "public, max-age=60")
		h.Set("Set-Cookie", "better-auth.session_token=planted")
		h.Set("X-Scope-Shared-UI", "not-delivered")
		switch r.URL.Path {
		case "/api/services": // a service with the route's own name
			h.Set("Content-Type", "application/json")
			w.Write([]byte(`{"services":[{"name":"shared-ui","label":"X","route":"/x","base_url":"http://` + r.Host + `","connected":true}]}`))
		case "/api/shared-ui/manifest":
			h.Set("Content-Type", "application/json")
			w.Write([]byte(`{"build_id":"` + build + `"}`))
		case "/api/shared-ui/builds/" + build + "/remoteEntry.js":
			h.Set("Content-Type", "text/javascript; charset=utf-8")
			w.Write([]byte("export const build = '" + build + "';"))
		case "/api/shared-ui/builds/" + build + "/assets/access.css":
			h.Set("Content-Type", "text/css; charset=utf-8")
		case "/api/shared-ui/builds/" + build + "/moved.js":
			http.Redirect(w, r, "https://elsewhere.example/evil.js", http.StatusFound)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(pylon.Close)
	return pylon.URL, seen
}

func TestSharedUI(t *testing.T) {
	f, a, s := setup(t)
	good := cookie(f.SignIn("alice"))
	token := a.Token(context.Background(), "one", good)
	if token == "" {
		t.Fatal("control: no token")
	}
	pylon, seen := sharedUIPylon(t, buildA)
	if err := s.Store.UpsertFort(context.Background(), domain.Fort{Name: "one", Pylon: &pylon}); err != nil {
		t.Fatal(err)
	}
	const immutable = "private, max-age=31536000, immutable"
	for _, c := range []struct {
		path           string
		status         int
		mime, cache    string
		accept, inside string
	}{
		{"/manifest", 200, "application/json", "no-store", "application/json", buildA},
		{"/builds/" + buildA + "/remoteEntry.js", 200, "text/javascript; charset=utf-8", immutable, "*/*", "export const build"},
		{"/builds/" + buildA + "/assets/access.css", 200, "text/css; charset=utf-8", immutable, "*/*", ""},
		// Another build is never answered with this one's file, nor kept as missing.
		{"/builds/" + buildB + "/remoteEntry.js", 404, "text/plain; charset=utf-8", "no-store", "*/*", ""},
	} {
		*seen = nil
		w := ask(s, "GET", sharedUIPath+c.path, good, "")
		h := w.Header()
		if w.Code != c.status || h.Get("Content-Type") != c.mime || h.Get("Cache-Control") != c.cache ||
			h.Get("X-Content-Type-Options") != "nosniff" || h.Get("Set-Cookie") != "" || h.Get("X-Scope-Shared-UI") != "" || !strings.Contains(w.Body.String(), c.inside) {
			t.Errorf("%s: %d %v %s", c.path, w.Code, h, w.Body)
		}
		if len(*seen) != 1 {
			t.Fatalf("%s: Pylon was asked %d times", c.path, len(*seen))
		}
		r := (*seen)[0]
		if r.Header.Get("Authorization") != "Bearer "+token || r.Header.Get("Accept") != c.accept || r.Header.Get("Cookie") != "" {
			t.Errorf("%s: Pylon got %v", c.path, r.Header)
		}
	}

	*seen = nil
	if w := ask(s, "GET", sharedUIPath+"/builds/"+buildA+"/moved.js", good, ""); w.Code != 502 || w.Header().Get("Location") != "" || len(*seen) != 1 {
		t.Errorf("a redirect: %d %v, %d requests", w.Code, w.Header(), len(*seen))
	}
	if w := ask(s, "POST", sharedUIPath+"/manifest", good, "{}"); w.Code != 405 {
		t.Errorf("POST: %d", w.Code)
	}
}

// TestSharedUIPaths: anything but the manifest and a file of a build is refused here,
// without asking Pylon or a service that calls itself shared-ui.
func TestSharedUIPaths(t *testing.T) {
	f, _, s := setup(t)
	good := cookie(f.SignIn("alice"))
	pylon, seen := sharedUIPylon(t, buildA)
	if err := s.Store.UpsertFort(context.Background(), domain.Fort{Name: "one", Pylon: &pylon}); err != nil {
		t.Fatal(err)
	}
	if s.refresh(context.Background(), "one", ""); !s.HasService(context.Background(), "one", "shared-ui") {
		t.Fatal("control: no such service")
	}
	*seen = nil
	for _, path := range []string{
		"", "/", "/manifest/", "/other", "/builds", "/builds/" + buildA, "/builds/" + buildA + "/", "/builds/latest/remoteEntry.js",
		"/builds/" + strings.ToUpper(buildA) + "/remoteEntry.js", "/builds/" + buildA[1:] + "/remoteEntry.js",
		"/builds/" + buildA + "/../" + buildB + "/remoteEntry.js", "/builds/" + buildA + "/%2e%2e/remoteEntry.js",
		"/builds/" + buildA + "/assets/", "/builds/" + buildA + "//remoteEntry.js", "/builds/" + buildA + "/a%2Fb.js",
		"/builds/" + buildA + "/a%5Cb.js", "/builds/" + buildA + "/.env", "/builds/" + buildA + "/a.js%0A",
	} {
		if w := ask(s, "GET", sharedUIPath+path, good, ""); w.Code != 404 {
			t.Errorf("%q: %d %s", path, w.Code, w.Body)
		}
	}
	if len(*seen) != 0 {
		t.Errorf("%d requests went on, first %s", len(*seen), (*seen)[0].URL)
	}
}

// TestSharedUIOfTwoForts: each fort has its own build, and only its own sign-in.
func TestSharedUIOfTwoForts(t *testing.T) {
	f, _, s := setup(t)
	good := cookie(f.SignIn("alice"))
	ctx := context.Background()
	seen := map[string]*[]*http.Request{}
	for fort, build := range map[string]string{"one": buildA, "two": buildB} {
		pylon, asked := sharedUIPylon(t, build)
		seen[fort] = asked
		if err := s.Store.UpsertFort(ctx, domain.Fort{Name: fort, Pylon: &pylon}); err != nil {
			t.Fatal(err)
		}
	}
	for fort, build := range map[string]string{"one": buildA, "two": buildB} {
		other := map[string]string{"one": buildB, "two": buildA}[fort]
		at := "/forts/" + fort + "/api/shared-ui"
		if w := ask(s, "GET", at+"/manifest", good, ""); !strings.Contains(w.Body.String(), build) {
			t.Errorf("%s: %s", fort, w.Body)
		}
		if w := ask(s, "GET", at+"/builds/"+other+"/remoteEntry.js", good, ""); w.Code != 404 {
			t.Errorf("%s has the other fort's build: %d", fort, w.Code)
		}
	}
	for _, r := range *seen["two"] {
		if r.Header.Get("Authorization") != "" {
			t.Error("fort two got the sign-in of fort one")
		}
	}
}

// TestSharedUINotDelivered: only a Pylon that answers 404 itself is said to have no
// shared UI. Scope's own 404s look the same but for that header.
func TestSharedUINotDelivered(t *testing.T) {
	f, _, s := setup(t)
	good := cookie(f.SignIn("alice"))
	ctx := context.Background()
	status := http.StatusNotFound
	pylon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) }))
	defer pylon.Close()
	for _, fort := range []domain.Fort{{Name: "one", Pylon: &pylon.URL}, {Name: "bare"}} {
		if err := s.Store.UpsertFort(ctx, fort); err != nil {
			t.Fatal(err)
		}
	}
	check := func(name, fort, path string, status int, says string) {
		t.Helper()
		w := ask(s, "GET", "/forts/"+fort+"/api/shared-ui"+path, good, "")
		if h := w.Header(); w.Code != status || h.Get("X-Scope-Shared-UI") != says || h.Get("Cache-Control") != "no-store" {
			t.Errorf("%s: %d %v", name, w.Code, h)
		}
	}
	check("an older Pylon", "one", "/manifest", 404, "not-delivered")
	check("a file that is gone", "one", "/builds/"+buildA+"/remoteEntry.js", 404, "")
	check("an unknown fort", "nowhere", "/manifest", 404, "")
	check("a fort without a Pylon", "bare", "/manifest", 404, "")
	status = http.StatusServiceUnavailable
	check("a Pylon that fails", "one", "/manifest", 503, "")
	status = http.StatusNotFound
	s.Lookup = func(context.Context, string) (domain.Fort, error) {
		return domain.Fort{}, errors.New("the store is locked")
	}
	check("a lookup that fails", "one", "/manifest", 404, "")
}

func TestSharedUIWithoutPylon(t *testing.T) {
	_, _, s := setup(t)
	if err := s.Store.UpsertFort(context.Background(), domain.Fort{Name: "one", Embedded: true}); err != nil {
		t.Fatal(err)
	}
	if w := ask(s, "GET", sharedUIPath+"/manifest", nil, ""); w.Code != 404 {
		t.Errorf("%d", w.Code)
	}
	if w := ask(s, "GET", "/api/forts", nil, ""); !strings.Contains(w.Body.String(), `"embedded":true`) {
		t.Errorf("the shell isn't told: %s", w.Body)
	}
}
