// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// iconPylon is a Pylon with a fort icon. Alice may change it, and so may whoever has
// no token: a request that Scope made in its own name must show.
type iconPylon struct {
	*httptest.Server
	mu   sync.Mutex
	sha  string
	old  bool // it has no fort icons
	seen []string
}

func (p *iconPylon) take() (out []string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	out, p.seen = p.seen, nil
	return out
}

func (p *iconPylon) set(sha string) { p.mu.Lock(); defer p.mu.Unlock(); p.sha = sha }

func (p *iconPylon) info(edit bool) map[string]any {
	info := map[string]any{}
	if edit {
		info["can_edit"] = true
	}
	if p.sha != "" {
		info["sha256"], info["sizes"] = p.sha, []int{16, 512}
	}
	return info
}

func newIconPylon(t *testing.T) *iconPylon {
	p := &iconPylon{}
	p.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p.mu.Lock()
		defer p.mu.Unlock()
		body, _ := io.ReadAll(r.Body)
		who := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		edit := who == "sf-alice" || who == ""
		answer := func(v any) {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(v)
		}
		if r.URL.Path == "/api/services" {
			list := map[string]any{"services": []any{}}
			if !p.old {
				list["fort_icon"] = p.info(edit)
			}
			answer(list)
			return
		}
		p.seen = append(p.seen, strings.Join([]string{r.Method, r.URL.RequestURI(), who, r.Header.Get("Cookie"), string(body)}, "|"))
		switch {
		case r.Method != http.MethodGet && !edit:
			w.WriteHeader(http.StatusForbidden)
		case r.Method == http.MethodPut && string(body) == "svg":
			w.WriteHeader(http.StatusBadRequest)
		case r.Method == http.MethodPut:
			p.sha = "sha-" + string(body)
			answer(p.info(true))
		case r.Method == http.MethodDelete:
			p.sha = ""
			w.WriteHeader(http.StatusNoContent)
		case p.sha == "":
			w.WriteHeader(http.StatusNotFound)
		default:
			h := w.Header()
			h.Set("Content-Type", "image/png")
			h.Set("X-Content-Type-Options", "nosniff")
			h.Set("Content-Security-Policy", "default-src 'none'; sandbox")
			h.Set("Cache-Control", "private, no-cache")
			h.Set("ETag", `"`+p.sha+`"`)
			if r.Header.Get("If-None-Match") == `"`+p.sha+`"` {
				w.WriteHeader(http.StatusNotModified)
				return
			}
			io.WriteString(w, "png")
		}
	}))
	t.Cleanup(p.Close)
	return p
}

const iconPath = "/forts/one/api/fort-icon"

// TestFortIconSessionIsolation is the server's half: nobody who is signed out learns of
// the icon, also not through a 304 or Scope's own credentials, and everyone hears only
// from Pylon whether they may change it. The shell's half is in fort-icon.test.ts.
func TestFortIconSessionIsolation(t *testing.T) {
	f, _, s := setup(t)
	pylon := newIconPylon(t)
	ctx := context.Background()
	if err := s.Store.UpsertFort(ctx, domain.Fort{Name: "one", Pylon: &pylon.URL}); err != nil {
		t.Fatal(err)
	}
	alice, bob := cookie(f.SignIn("alice")), cookie(f.SignIn("bob"))
	icon := func(h http.Header) any {
		t.Helper()
		w := ask(s, "GET", "/forts/one/api/services", h.Clone(), "")
		var got map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != 200 {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
		return got["fort_icon"]
	}
	wantIcon := func(name string, h http.Header, want any) {
		t.Helper()
		if got := icon(h); !reflect.DeepEqual(got, want) {
			t.Errorf("%s: fort_icon %v, want %v", name, got, want)
		}
	}
	none := []any{}
	s.refresh(ctx, "one", "") // the background asks without a user's token

	wantIcon("alice, no icon", alice, map[string]any{"can_edit": true, "sizes": none})
	wantIcon("bob, no icon", bob, map[string]any{"can_edit": false, "sizes": none})
	wantIcon("signed out, no icon", nil, nil)

	pylon.set("sha-1")
	s.refresh(ctx, "one", "")
	sizes := []any{16., 512.}
	wantIcon("alice", alice, map[string]any{"can_edit": true, "sizes": sizes, "sha256": "sha-1"})
	wantIcon("bob", bob, map[string]any{"can_edit": false, "sizes": sizes, "sha256": "sha-1"})
	wantIcon("signed out", nil, nil)
	pylon.take()

	get := func(h http.Header, method string) *httptest.ResponseRecorder {
		h = h.Clone()
		if h == nil {
			h = http.Header{}
		}
		h.Set("If-None-Match", `"sha-1"`)
		return ask(s, method, iconPath+"?size=64&v=sha-1", h, "")
	}
	w := ask(s, "GET", iconPath+"?size=64&v=sha-1", bob.Clone(), "")
	if w.Code != 200 || w.Body.String() != "png" {
		t.Errorf("bob: %d %s", w.Code, w.Body)
	}
	for name, want := range map[string]string{"Cache-Control": "private, no-cache", "Etag": `"sha-1"`, "X-Content-Type-Options": "nosniff",
		"Content-Type": "image/png", "Content-Security-Policy": "default-src 'none'; sandbox"} {
		if got := w.Header().Get(name); got != want {
			t.Errorf("%s: %q, want %q", name, got, want)
		}
	}
	if w := get(bob, "GET"); w.Code != 304 {
		t.Errorf("bob has the picture: %d, want 304", w.Code)
	}
	if got := strings.Join(pylon.take(), "\n"); got != "GET|/api/fort-icon?size=64|sf-bob||\nGET|/api/fort-icon?size=64|sf-bob||" {
		t.Errorf("Pylon got %q", got)
	}

	// The same address after the sign-out, and for somebody who never was signed in.
	f.Revoke()
	s.Auth.Refused("one", "sf-bob", bob)
	for name, h := range map[string]http.Header{"after the sign-out": bob, "a stranger": nil, "an unknown session": cookie("better-auth.session_token=x")} {
		for _, method := range []string{"GET", "HEAD", "PUT", "DELETE"} {
			if w := get(h, method); w.Code != 401 || w.Header().Get("Etag") != "" || w.Header().Get("Cache-Control") != "no-store" {
				t.Errorf("%s: %s %d %v", name, method, w.Code, w.Header())
			}
		}
		wantIcon(name, h, nil)
	}
	if got := pylon.take(); got != nil {
		t.Errorf("Pylon was asked for somebody who is signed out: %q", got)
	}

	// A Pylon that has no fort icons.
	alice = cookie(f.SignIn("alice"))
	pylon.mu.Lock()
	pylon.old = true
	pylon.mu.Unlock()
	s.Forget("one")
	wantIcon("an older Pylon", alice, nil)
}

// TestFortIconChange: only Scope's own page changes the icon, with the caller's token.
// The other open shells hear of it at once, without the caller's right to change it.
func TestFortIconChange(t *testing.T) {
	const origin = "http://example.com" // the host of httptest's requests
	f, _, s := setup(t)
	pylon := newIconPylon(t)
	ctx := context.Background()
	if err := s.Store.UpsertFort(ctx, domain.Fort{Name: "one", Pylon: &pylon.URL}); err != nil {
		t.Fatal(err)
	}
	s.refresh(ctx, "one", "")
	alice, bob := f.SignIn("alice"), f.SignIn("bob")

	web := httptest.NewServer(s)
	t.Cleanup(web.Close)
	t.Cleanup(s.users.close)
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(web.URL, "http")+"/ws/shell", http.Header{"Cookie": {bob}, "Origin": {web.URL}})
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	frame := func() string {
		t.Helper()
		for {
			var got struct {
				Type string
				Icon json.RawMessage `json:"fort_icon"`
			}
			ws.SetReadDeadline(time.Now().Add(10 * time.Second))
			if err := ws.ReadJSON(&got); err != nil {
				t.Fatal(err)
			}
			if got.Type == "services_changed" {
				return string(got.Icon)
			}
		}
	}
	if got := frame(); got != `{"sizes":[]}` {
		t.Errorf("first frame: %s", got)
	}

	for _, c := range []struct {
		name, method, user, body string
		header                   []string
		status                   int
		sent, pushed             string // "": nothing
	}{
		{"set", "PUT", alice, "a", []string{"Origin", origin, "Content-Type", "image/png"}, 200, "PUT|/api/fort-icon|sf-alice||a", `{"sha256":"sha-a","sizes":[16,512]}`},
		{"refused", "PUT", alice, "svg", []string{"Origin", origin}, 400, "PUT|/api/fort-icon|sf-alice||svg", ""},
		{"no permission", "PUT", bob, "b", []string{"Origin", origin}, 403, "PUT|/api/fort-icon|sf-bob||b", ""},
		{"another origin", "PUT", alice, "b", []string{"Origin", "https://evil.example"}, 403, "", ""},
		{"no origin", "DELETE", alice, "", nil, 403, "", ""},
		{"the same site", "DELETE", alice, "", []string{"Sec-Fetch-Site", "same-site"}, 403, "", ""},
		{"POST", "POST", alice, "b", []string{"Origin", origin}, 405, "", ""},
		{"change", "PUT", alice, "c", []string{"Origin", origin}, 200, "PUT|/api/fort-icon|sf-alice||c", `{"sha256":"sha-c","sizes":[16,512]}`},
		{"remove", "DELETE", alice, "", []string{"Sec-Fetch-Site", "same-origin"}, 204, "DELETE|/api/fort-icon|sf-alice||", `{"sizes":[]}`},
	} {
		h := cookie(c.user)
		for i := 0; i < len(c.header); i += 2 {
			h.Set(c.header[i], c.header[i+1])
		}
		w := ask(s, c.method, iconPath, h, c.body)
		if got := strings.Join(pylon.take(), "\n"); w.Code != c.status || got != c.sent {
			t.Errorf("%s: %d, Pylon got %q; want %d, %q", c.name, w.Code, got, c.status, c.sent)
		}
		if c.pushed != "" {
			if got := frame(); got != c.pushed {
				t.Errorf("%s: pushed %s, want %s", c.name, got, c.pushed)
			}
		}
	}
}
