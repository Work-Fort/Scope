// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
	"github.com/Work-Fort/Scope/go/scope/internal/passport"
	"github.com/Work-Fort/Scope/go/scope/internal/store"
	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
)

const framePolicy = "Content-Security-Policy"

// shells is a web server or an app's private server for one fort.
type shells struct {
	*Server
	fort *testfort.Fort
	web  string // the web server's origin
	own  string // alice's cookie
	key  string // see loopback.Bootstrap
}

func liveDesign(t *testing.T, embedded, app bool, pattern string) *shells {
	t.Helper()
	f := testfort.New(t)
	f.Previews.Declare(pattern)
	ctx := context.Background()
	db, err := store.Open(ctx, ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if err := db.UpsertFort(ctx, domain.Fort{Name: "one", Pylon: &f.URL, Local: embedded, Embedded: embedded}); err != nil {
		t.Fatal(err)
	}
	cookies := NewCookieAuth("one", f.URL+"/passport", passport.New())
	out := &shells{fort: f, own: f.SignIn("alice")}
	o := Options{Ports: testPorts, Store: db, Auth: cookies, Fort: "one", Web: fstest.MapFS{"index.html": {Data: []byte("shell")}, "a.js": {Data: []byte("let a")}}}
	if app {
		o.App, o.Auth = true, signedIn{cookies}
	}
	if app {
		p, err := loopback.StartPreviews()
		if err != nil {
			t.Fatal(err)
		}
		page, err := p.StartPage(http.NotFoundHandler(), func(context.Context, string, json.RawMessage) (any, error) { return nil, nil })
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { page.Close() })
		o.Previews, out.key = p, page.Bootstrap().PreviewKey
	}
	out.Server = New(o)
	front := httptest.NewServer(out.Server)
	t.Cleanup(front.Close)
	out.web = front.URL
	return out
}

func (s *shells) send(t *testing.T, method, path, body string, change ...string) (*http.Response, string) {
	t.Helper()
	r, _ := http.NewRequest(method, s.web+path, strings.NewReader(body))
	r.Header = http.Header{"Origin": {s.web}, "Sec-Fetch-Site": {"same-origin"}, "Content-Type": {"application/json"}, "Cookie": {s.own}}
	for i := 0; i < len(change); i += 2 {
		if r.Header.Del(change[i]); change[i+1] != "" {
			r.Header.Set(change[i], change[i+1])
		}
	}
	resp, err := http.DefaultTransport.RoundTrip(r)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return resp, string(b)
}

// TestWebShellFramesOnlyDeclaredPreviewOrigin: the policy of the web server's pages.
func TestWebShellFramesOnlyDeclaredPreviewOrigin(t *testing.T) {
	for declared, want := range map[string]string{
		"https://*.apps.example.com": "frame-src 'self' https://*.apps.example.com",
		"http://*.localhost:17300":   "frame-src 'self' http://*.localhost:17300",
		"http://*.apps.fort.lan":     "frame-src 'self' http://*.apps.fort.lan",
		"":                           "frame-src 'self'",
		"https:":                     "frame-src 'self'",
		"*":                          "frame-src 'self'",
		"https://*":                  "frame-src 'self'",
		"https://*.com":              "frame-src 'self'",
		"https://*.a.com https:":     "frame-src 'self'",
		"https://*.a.com; img-src *": "frame-src 'self'",
	} {
		s := liveDesign(t, false, false, declared)
		if resp, _ := s.send(t, "GET", "/", "", "Cookie", ""); resp.Header.Get(framePolicy) != "frame-src 'self'" {
			t.Errorf("%q, before the sign-in: %q", declared, resp.Header.Get(framePolicy))
		}
		// The first page of a signed-in caller has it already, whichever its route.
		for _, path := range []string{"/", "/forts/one/chat", "/index.html"} {
			if resp, body := s.send(t, "GET", path, ""); body != "shell" || !slices.Equal(resp.Header.Values(framePolicy), []string{want}) {
				t.Errorf("%q, %s: %q, want %q", declared, path, resp.Header.Values(framePolicy), want)
			}
		}
		if resp, _ := s.send(t, "GET", "/a.js", ""); resp.Header.Get(framePolicy) != "" {
			t.Errorf("a script has a policy")
		}
	}

	s := liveDesign(t, false, false, "https://*.old.example.com")
	s.refresh(context.Background(), "one", "sf-alice")
	s.fort.Previews.Declare("https://*.new.example.com")
	s.refresh(context.Background(), "one", "sf-alice")
	if resp, _ := s.send(t, "GET", "/", ""); resp.Header.Get(framePolicy) != "frame-src 'self' https://*.new.example.com" {
		t.Errorf("after a change: %q", resp.Header.Get(framePolicy))
	}
	s.Forget("one")
	if resp, _ := s.send(t, "GET", "/", "", "Cookie", ""); resp.Header.Get(framePolicy) != "frame-src 'self'" {
		t.Errorf("signed out: %q", resp.Header.Get(framePolicy))
	}
}

func TestWebPreviewIsForThePageItself(t *testing.T) {
	s := liveDesign(t, false, false, "https://*.apps.example.com")
	const at = "/forts/one/api/previews"
	resp, body := s.send(t, "POST", at, `{"preview_ref":"ref-1","parent_origin":"https://evil.example"}`)
	if resp.StatusCode != 201 || !strings.Contains(body, `"launch_url":"https://p1.apps.example.com/.well-known/workfort/preview-launch/#ticket"`) ||
		!strings.Contains(resp.Header.Get("Cache-Control"), "no-store") {
		t.Fatalf("%d %s", resp.StatusCode, body)
	}
	asked := s.fort.Previews.Asked()
	var sent map[string]string
	json.Unmarshal([]byte(asked[0].Body), &sent)
	if sent["parent_origin"] != s.web || sent["preview_ref"] != "ref-1" || asked[0].Bearer != "Bearer sf-alice" {
		t.Errorf("Pylon was asked %+v", asked[0])
	}
	for name, change := range map[string][]string{
		"another origin":       {"Origin", "https://evil.example", "Sec-Fetch-Site", "cross-site"},
		"another of this site": {"Sec-Fetch-Site", "same-site"},
		"a form":               {"Content-Type", "text/plain"},
		"no origin":            {"Origin", ""},
	} {
		if resp, _ := s.send(t, "POST", at, `{"preview_ref":"ref-1"}`, change...); resp.StatusCode != 403 {
			t.Errorf("%s: %d", name, resp.StatusCode)
		}
	}
	if resp, _ := s.send(t, "DELETE", at+"/pv_1", "", "Origin", "https://evil.example"); resp.StatusCode != 403 {
		t.Errorf("ended from elsewhere: %d", resp.StatusCode)
	}
	if n := len(s.fort.Previews.Asked()) + len(s.fort.Previews.Ended()); n != 1 {
		t.Errorf("Pylon got %d requests", n)
	}
	for _, id := range []string{"", "a%2Fb", "%2e%2e", "a/b"} {
		if resp, _ := s.send(t, "DELETE", at+"/"+id, ""); resp.StatusCode != 400 {
			t.Errorf("the id %q: %d", id, resp.StatusCode)
		}
	}
	if resp, _ := s.send(t, "DELETE", at+"/pv_1", ""); resp.StatusCode != 204 || !slices.Equal(s.fort.Previews.Ended(), []string{"pv_1"}) {
		t.Errorf("ended: %d %q", resp.StatusCode, s.fort.Previews.Ended())
	}
	if resp, _ := s.send(t, "POST", at, `{"preview_ref":"other"}`); resp.StatusCode != 404 {
		t.Errorf("an unknown preview: %d", resp.StatusCode)
	}
	s.fort.Previews.Declare("")
	if resp, body := s.send(t, "POST", at, `{"preview_ref":"ref-1"}`); resp.StatusCode != 409 || !strings.Contains(body, "preview_unavailable") {
		t.Errorf("without an app domain: %d %s", resp.StatusCode, body)
	}
}

// TestEmbeddedAndFlowWorkerLiveDesignHMR is Scope's half: a development server's page, its
// files and its update socket in an app's frame, through the relay of a fort on this
// computer and of one elsewhere, until the viewer loses access. internal/webview has the
// same in a real window.
func TestEmbeddedAndFlowWorkerLiveDesignHMR(t *testing.T) {
	for _, embedded := range []bool{true, false} {
		t.Run(map[bool]string{true: "embedded fort", false: "connected fort"}[embedded], func(t *testing.T) {
			s := liveDesign(t, embedded, true, "") // the relay needs no app domain
			const at = "/forts/one/api/previews"
			begin := func() (p domain.Preview, get func(path, dest string) (*http.Response, string), dial func() *websocket.Conn) {
				resp, body := s.send(t, "POST", at, `{"preview_ref":"ref-1","parent_origin":"https://evil.example"}`)
				if json.Unmarshal([]byte(body), &p) != nil || resp.StatusCode != 201 || p.ID == "" || p.Origin != s.Previews.Origin() || !strings.HasPrefix(p.LaunchURL, p.Origin+"/") {
					t.Fatalf("%d %s", resp.StatusCode, body)
				}
				host := strings.TrimPrefix(p.Origin, "http://")
				_, port, _ := net.SplitHostPort(host)
				cookie, key := "", "Basic "+base64.StdEncoding.EncodeToString([]byte("preview:"+s.key))
				get = func(path, dest string) (*http.Response, string) {
					site := "same-origin"
					if dest == "iframe" {
						site = "cross-site"
					}
					h := http.Header{"Sec-Fetch-Dest": {dest}, "Sec-Fetch-Site": {site}, "Sec-Fetch-Mode": {"navigate"}, "Referer": {"x"}}
					if s.key != "" {
						h.Set("Authorization", key)
					}
					r := sender(t, "http://127.0.0.1:"+port, host, cookie)(path, h)
					b, _ := io.ReadAll(r.Body)
					return r, string(b)
				}
				launch, _ := get(strings.TrimPrefix(p.LaunchURL, p.Origin), "iframe")
				cookie, _, _ = strings.Cut(launch.Header.Get("Set-Cookie"), ";")
				return p, get, func() *websocket.Conn {
					protocols := []string{"vite-hmr"}
					if s.key != "" {
						r, _ := http.NewRequest("POST", "http://127.0.0.1:"+port+"/.well-known/workfort/preview-launch/socket", nil)
						r.Host, r.Header = host, http.Header{"Origin": {p.Origin}, "Authorization": {key}}
						resp, err := http.DefaultTransport.RoundTrip(r)
						if err != nil {
							t.Fatal(err)
						}
						b, _ := io.ReadAll(resp.Body)
						resp.Body.Close()
						protocols = append(protocols, loopback.PreviewProtocol, loopback.PreviewProtocol+"."+string(b))
					}
					d := websocket.Dialer{Subprotocols: protocols, NetDial: func(string, string) (net.Conn, error) { return net.Dial("tcp", "127.0.0.1:"+port) }}
					ws, _, err := d.Dial("ws://"+host+"/hmr", http.Header{"Origin": {p.Origin}, "Cookie": {cookie}})
					if err != nil {
						t.Fatal(err)
					}
					ws.SetReadDeadline(time.Now().Add(10 * time.Second))
					return ws
				}
			}
			closed := func(ws *websocket.Conn) bool {
				_, _, err := ws.ReadMessage()
				return err != nil && !strings.Contains(err.Error(), "timeout")
			}

			p, get, dial := begin()
			if got := s.fort.Previews.Asked()[0]; strings.Contains(got.Body, "parent_origin") || got.Bearer != "Bearer sf-alice" {
				t.Errorf("Pylon was asked %+v", got)
			}
			if resp, body := get("/", "iframe"); resp.StatusCode != 200 || !strings.Contains(body, "/app.js") || resp.Header.Get("Set-Cookie") != "" {
				t.Errorf("the page: %d %q", resp.StatusCode, body)
			}
			if resp, body := get("/app.js", "script"); resp.StatusCode != 200 || !strings.Contains(body, "vite-hmr") {
				t.Errorf("its script: %d", resp.StatusCode)
			}
			if resp, _ := get("/a/%2e%2e/%2e%2e/%2e%2e/x", "script"); resp.StatusCode != 400 {
				t.Errorf("a way out of the preview: %d", resp.StatusCode)
			}
			ws := dial()
			defer ws.Close()
			for deadline := time.Now().Add(5 * time.Second); s.fort.Previews.Push("second") == 0 && time.Now().Before(deadline); {
				time.Sleep(10 * time.Millisecond)
			}
			if _, m, err := ws.ReadMessage(); err != nil || string(m) != "second" || ws.Subprotocol() != "vite-hmr" {
				t.Errorf("update %q %v, protocol %q", m, err, ws.Subprotocol())
			}
			if leaks := s.fort.Previews.Leaks(); len(leaks) > 0 {
				t.Errorf("Pylon's relay got %q", leaks)
			}

			if resp, _ := get("/", "iframe"); resp.StatusCode != 200 || !slices.Equal(resp.Header.Values("Permissions-Policy"), []string{"camera=(), microphone=(), geolocation=()"}) {
				t.Errorf("a preview may ask for devices: %d %q", resp.StatusCode, resp.Header.Values("Permissions-Policy"))
			}

			s.fort.Previews.Lose()
			if !closed(ws) {
				t.Error("the socket outlives the access")
			}
			if resp, _ := get("/", "iframe"); resp.StatusCode != 403 {
				t.Errorf("without access: %d", resp.StatusCode)
			}

			for name, end := range map[string]func(id string){
				"the page ends it": func(id string) {
					if resp, _ := s.send(t, "DELETE", at+"/"+id, ""); resp.StatusCode != 204 {
						t.Errorf("DELETE: %d", resp.StatusCode)
					}
				},
				"sign-out":           func(string) { s.Forget("one") },
				"another fort shown": func(string) { s.Switch("two"); s.Switch("one") },
			} {
				p, get, dial = begin()
				ws := dial()
				end(p.ID)
				if !closed(ws) {
					t.Errorf("%s: the socket goes on", name)
				}
				if resp, _ := get("/", "iframe"); resp.StatusCode != 401 {
					t.Errorf("%s: %d", name, resp.StatusCode)
				}
				ws.Close()
			}
		})
	}
}
