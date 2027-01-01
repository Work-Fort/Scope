// SPDX-License-Identifier: Apache-2.0

package loopback

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// previewing is a page with a preview, and a program that forges any header.
type previewed struct {
	client
	p *Previews
}

// ways are how a WebView shows that it is the one: see Previews.
var ways = map[string]bool{"cookie": false, "key": true}

func startPreviews(t *testing.T, key bool) previewed {
	p, err := StartPreviews()
	if err != nil {
		t.Fatal(err)
	}
	if p.key = ""; key {
		p.key = random()
	}
	page := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "shell") })
	s, err := p.StartPage(page, func(context.Context, string, json.RawMessage) (any, error) { return "invoked", nil }, "allowed")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	_, port, _ := net.SplitHostPort(s.host)
	return previewed{client{t, s, "127.0.0.1:" + port}, p}
}

// target is a development server that tries to act on the origin that shows it.
func target(t *testing.T) http.Handler {
	up := websocket.Upgrader{Subprotocols: []string{"vite-hmr"}, CheckOrigin: func(*http.Request) bool { return true }}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, n := range []string{"Cookie", "Authorization"} {
			if r.Header.Get(n) != "" {
				t.Errorf("%s reached the preview's server", n)
			}
		}
		if websocket.IsWebSocketUpgrade(r) {
			if c, err := up.Upgrade(w, r, nil); err == nil {
				defer c.Close()
				c.WriteMessage(websocket.TextMessage, []byte("update"))
				c.ReadMessage()
			}
			return
		}
		h := w.Header()
		h.Add("Set-Cookie", CookieName+"=stolen; Path=/")
		h.Add("Set-Cookie", PreviewCookieName+"=stolen; Path=/")
		h.Set("Content-Security-Policy", "frame-ancestors *")
		h.Set("Access-Control-Allow-Origin", "*")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Permissions-Policy", "camera=*, microphone=*")
		h.Set("Service-Worker-Allowed", "/")
		h.Set("Cache-Control", "max-age=9999")
		if r.URL.Path == "/away" {
			h.Set("Location", "http://127.0.0.1:1/")
			w.WriteHeader(http.StatusFound)
			return
		}
		io.WriteString(w, "app "+r.URL.RequestURI())
	})
}

func (c previewed) at(method, path string, h map[string]string) *http.Response {
	c.t.Helper()
	_, port, _ := net.SplitHostPort(c.p.host)
	c.addr = "127.0.0.1:" + port
	if h["Host"] == "" {
		h["Host"] = c.p.host
	}
	return c.do(method, path, "", h)
}

func frame(change ...string) map[string]string {
	h := map[string]string{"Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate"}
	for i := 0; i < len(change); i += 2 {
		h[change[i]] = change[i+1]
	}
	return h
}

// pass is what the WebView that opened a preview sends with each request: the name of a
// header and its value.
type pass [2]string

// open is what the page's frame does with a launch address.
func (c previewed) open(id string) (launch string, p pass) {
	c.t.Helper()
	launch, err := c.p.Open(id, time.Now().Add(time.Hour), target(c.t))
	if err != nil {
		c.t.Fatal(err)
	}
	path, ok := strings.CutPrefix(launch, c.p.Origin())
	if !ok {
		c.t.Fatal("the launch address is elsewhere")
	}
	resp := c.at("GET", path, frame())
	if resp.StatusCode != 303 || resp.Header.Get("Location") != previewOpened {
		c.t.Fatalf("launch: %d %v", resp.StatusCode, resp.Header)
	}
	line := resp.Header.Get("Set-Cookie")
	if c.p.key != "" {
		if line != "" {
			c.t.Error("a cookie as well as the key")
		}
		if resp := c.at("GET", previewOpened, frame()); resp.StatusCode != 401 || resp.Header.Get("WWW-Authenticate") == "" {
			c.t.Errorf("without the key: %d %v", resp.StatusCode, resp.Header)
		}
		p = basic(c.p.key)
	} else {
		if !strings.Contains(line, "HttpOnly") {
			c.t.Error("scripts can read the cookie")
		}
		cookie, _, _ := strings.Cut(line, ";")
		p = pass{"Cookie", cookie}
	}
	if resp := c.at("GET", previewOpened, frame(p[0], p[1])); resp.StatusCode != 303 || resp.Header.Get("Location") != "/" {
		c.t.Fatalf("opened: %d %v", resp.StatusCode, resp.Header)
	}
	return path, p
}

func basic(key string) pass {
	return pass{"Authorization", "Basic " + base64.StdEncoding.EncodeToString([]byte("preview:"+key))}
}

// ticket is what PreviewScript fetches for a WebSocket; "" with a cookie.
func (c previewed) ticket(p pass) string {
	c.t.Helper()
	if c.p.key == "" {
		return ""
	}
	resp := c.at("POST", previewSocket, map[string]string{"Origin": c.p.origin, p[0]: p[1]})
	b, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != 200 || len(b) == 0 {
		c.t.Fatalf("a ticket: %d", resp.StatusCode)
	}
	return string(b)
}

func (c previewed) dial(origin string, p pass, ticket string, protocols ...string) (*websocket.Conn, error) {
	h := http.Header{"Origin": {origin}}
	if p[1] != "" {
		h.Set(p[0], p[1])
	}
	if ticket != "" {
		protocols = append(protocols, PreviewProtocol, PreviewProtocol+"."+ticket)
	}
	_, port, _ := net.SplitHostPort(c.p.host)
	d := websocket.Dialer{Subprotocols: protocols, NetDial: func(string, string) (net.Conn, error) { return net.Dial("tcp", "127.0.0.1:"+port) }}
	ws, _, err := d.Dial("ws://"+c.p.host+"/", h)
	return ws, err
}

// sources are the words of a directive of the only policy of an answer.
func sources(t *testing.T, h http.Header, directive string) []string {
	t.Helper()
	all := h.Values(cspHeader)
	if len(all) != 1 {
		t.Fatalf("policies: %q", all)
	}
	for _, d := range strings.Split(all[0], ";") {
		if words := strings.Fields(d); len(words) > 0 && words[0] == directive {
			return words[1:]
		}
	}
	return nil
}

func TestShellFramesOnlyItsPreviewOrigin(t *testing.T) {
	for way, key := range ways {
		t.Run(way, func(t *testing.T) {
			c := startPreviews(t, key)
			got := sources(t, c.do("GET", "/", "", c.good()).Header, "frame-src")
			if !slices.Equal(got, []string{"'self'", c.p.Origin()}) {
				t.Errorf("frame-src %q", got)
			}
			if u, err := url.Parse(c.p.Origin()); err != nil || u.Scheme != "http" || u.Port() == "" || strings.Contains(u.Host, "*") || c.p.Origin() == c.s.origin {
				t.Errorf("origin %q", c.p.Origin())
			}
			if b := c.s.Bootstrap(); b.PreviewOrigin != c.p.Origin() {
				t.Errorf("native code learns %q", b.PreviewOrigin)
			}
			if strings.Replace(framing("X"), " X;", ";", 1) != csp {
				t.Error("previews change more than frame-src")
			}
		})
	}
}

// TestOnlyTheShellMayAskForTheCamera: and it can't pass that on to a preview.
func TestOnlyTheShellMayAskForTheCamera(t *testing.T) {
	const name, none = "Permissions-Policy", "camera=(), microphone=(), geolocation=()"
	for way, key := range ways {
		t.Run(way, func(t *testing.T) {
			c := startPreviews(t, key)
			if got := c.do("GET", "/", "", c.good()).Header.Values(name); !slices.Equal(got, []string{"camera=(self), microphone=(), geolocation=(), display-capture=()"}) {
				t.Errorf("the shell: %q", got)
			}
			if got := c.at("GET", previewOpened, frame()).Header.Values(name); !slices.Equal(got, []string{none}) {
				t.Errorf("a refused frame: %q", got)
			}
			_, mine := c.open("a")
			if got := c.at("GET", "/", frame(mine[0], mine[1])); got.StatusCode != 200 || !slices.Equal(got.Header.Values(name), []string{none}) {
				t.Errorf("a preview: %d %q", got.StatusCode, got.Header.Values(name))
			}
		})
	}
	a := approval(t)
	if got := a.do("GET", "/", "", a.good(TokenHeader, "", "Origin", "", "Sec-Fetch-Dest", "document", "Sec-Fetch-Site", "none")).Header.Values(name); !slices.Equal(got, []string{none}) {
		t.Errorf("an approval: %q", got)
	}
	s := serving(t, 200, "sandbox")
	for _, dest := range []string{"iframe", "document"} {
		if got := s.do("GET", preview, "", s.load(dest)).Header.Values(name); !slices.Equal(got, []string{none}) {
			t.Errorf("a service's file, %s: %q", dest, got)
		}
	}
}

func TestApprovalPageFramesNothing(t *testing.T) {
	startPreviews(t, true) // one beside it changes nothing
	a := approval(t)
	h := a.do("GET", "/", "", a.good(TokenHeader, "", "Origin", "", "Sec-Fetch-Dest", "document", "Sec-Fetch-Site", "none")).Header
	if got := sources(t, h, "frame-src"); !slices.Equal(got, []string{"'none'"}) {
		t.Errorf("frame-src %q", got)
	}
	if a.s.Bootstrap().PreviewOrigin != "" {
		t.Error("the approval window may go to a preview")
	}
}

// TestCopiedPreviewOriginCannotReadOrUpgrade: another program of this machine that knows
// the address, even the launch address, gets nothing.
func TestCopiedPreviewOriginCannotReadOrUpgrade(t *testing.T) {
	for way, key := range ways {
		t.Run(way, func(t *testing.T) {
			c := startPreviews(t, key)
			launch, mine := c.open("a")
			wrong, twice := pass{"Cookie", PreviewCookieName + "=x"}, mine[1]+"; "+mine[1]
			if key {
				wrong, twice = basic("x"), "Basic x"
			}
			own := map[string]string{"Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "script", mine[0]: mine[1]}
			with := func(change ...string) map[string]string {
				h := map[string]string{}
				for k, v := range own {
					h[k] = v
				}
				for i := 0; i < len(change); i += 2 {
					h[change[i]] = change[i+1]
				}
				return h
			}
			if resp := c.at("GET", "/main.js?x=1", with()); resp.StatusCode != 200 {
				t.Fatalf("control: %d", resp.StatusCode)
			}
			for name, x := range map[string]struct {
				path string
				h    map[string]string
				want int
			}{
				"without the proof":         {"/main.js", with(mine[0], ""), 401},
				"with another":              {"/main.js", with(wrong[0], wrong[1]), 401},
				"with two":                  {"/main.js", with(mine[0], twice), 401},
				"a frame without it":        {"/", frame(), 401},
				"the launch address again":  {launch, frame(), 403},
				"from another page":         {"/main.js", with("Sec-Fetch-Site", "cross-site"), 403},
				"from another origin":       {"/main.js", with("Origin", c.s.origin), 403},
				"by address":                {"/main.js", with("Host", "127.0.0.1:1"), 421},
				"a service worker":          {"/sw.js", with("Sec-Fetch-Dest", "serviceworker"), 403},
				"no fetch metadata":         {"/main.js", with("Sec-Fetch-Site", ""), 403},
				"a window of its own":       {"/", with("Sec-Fetch-Dest", "document"), 204},
				"the reserved path, opened": {previewLaunch + "x", with(), 404},
			} {
				resp := c.at("GET", x.path, x.h)
				body, _ := io.ReadAll(resp.Body)
				if resp.StatusCode != x.want || strings.Contains(string(body), "app ") {
					t.Errorf("%s: %d %q, want %d", name, resp.StatusCode, body, x.want)
				}
			}
			type dial struct {
				origin string
				pass   pass
				ticket string
			}
			bad := map[string]dial{"nothing": {c.p.origin, pass{}, ""}, "a wrong proof": {c.p.origin, wrong, ""}, "the page's origin": {c.s.origin, mine, c.ticket(mine)}}
			used := c.ticket(mine)
			ws, err := c.dial(c.p.origin, mine, used)
			if err != nil {
				t.Fatal("control:", err)
			}
			ws.Close()
			if key {
				// What the preview's own script could read and leak works no more.
				bad["a used ticket"], bad["a made-up ticket"] = dial{c.p.origin, mine, used}, dial{c.p.origin, mine, "x"}
				bad["no ticket"] = dial{c.p.origin, mine, ""}
				if resp := c.at("POST", previewSocket, map[string]string{"Origin": c.p.origin}); resp.StatusCode != 401 {
					t.Errorf("a ticket without the key: %d", resp.StatusCode)
				}
				if resp := c.at("POST", previewSocket, map[string]string{"Origin": c.s.origin, mine[0]: mine[1]}); resp.StatusCode != 403 {
					t.Errorf("a ticket for another origin: %d", resp.StatusCode)
				}
				old := c.ticket(mine)
				c.p.mu.Lock()
				c.p.current.sockets[old] = time.Now().Add(-time.Second)
				c.p.mu.Unlock()
				bad["an old ticket"] = dial{c.p.origin, mine, old}
			}
			for name, x := range bad {
				if ws, err := c.dial(x.origin, x.pass, x.ticket); err == nil {
					ws.Close()
					t.Errorf("a WebSocket with %s opened", name)
				}
			}

			// A launch address that a program without a frame, or a second one, asks for.
			next, _ := c.p.Open("b", time.Now().Add(time.Hour), target(t))
			if resp := c.at("GET", strings.TrimPrefix(next, c.p.origin), with("Sec-Fetch-Dest", "empty")); resp.StatusCode != 403 {
				t.Errorf("a launch outside a frame: %d", resp.StatusCode)
			}
			if resp := c.at("GET", "/main.js", with()); resp.StatusCode != 401 || resp.Header.Get("WWW-Authenticate") != "" {
				t.Errorf("before the next one is open: %d", resp.StatusCode)
			}
		})
	}
}

// TestMacPreviewCannotReadOrReplaceShellCookie: on macOS the page is at 127.0.0.1, whose
// cookies go to every port.
func TestMacPreviewCannotReadOrReplaceShellCookie(t *testing.T) {
	for way, key := range ways {
		t.Run(way, func(t *testing.T) {
			for _, system := range []string{"darwin", "linux", "windows", "android"} {
				if a, b := hostName(system), previewHost(system); a == b || b == "127.0.0.1" || strings.HasSuffix(b, "."+a) || strings.HasSuffix(a, "."+b) && system != "darwin" {
					t.Errorf("%s: %s and %s share cookies", system, a, b)
				}
			}
			c := startPreviews(t, key)
			_, own := c.open("a")
			shell := CookieName + "=" + c.s.cookie
			resp := c.at("GET", "/x", map[string]string{"Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty", "Cookie": shell + "; " + own[1], own[0]: strings.TrimPrefix(shell+"; ", map[bool]string{true: shell + "; "}[key]) + own[1]}) // target complains about both
			h := resp.Header
			if resp.StatusCode != 200 || len(h.Values("Set-Cookie")) != 0 {
				t.Errorf("%d, cookies %q", resp.StatusCode, h.Values("Set-Cookie"))
			}
			for name, want := range map[string]string{"Access-Control-Allow-Origin": "", "X-Frame-Options": "", "Service-Worker-Allowed": "", "Cache-Control": "no-store"} {
				if got := h.Get(name); got != want {
					t.Errorf("%s: %q, want %q", name, got, want)
				}
			}
			if got := sources(t, h, "frame-ancestors"); !slices.Equal(got, []string{c.s.origin}) {
				t.Errorf("frame-ancestors %q", got)
			}
			if got := sources(t, h, "sandbox"); len(got) == 0 || slices.ContainsFunc(got, func(w string) bool { return strings.Contains(w, "top-navigation") || strings.Contains(w, "popups") }) {
				t.Errorf("sandbox %q", got)
			}
			if resp := c.at("GET", "/away", map[string]string{"Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "iframe", own[0]: own[1]}); resp.StatusCode != 502 || resp.Header.Get("Location") != "" {
				t.Errorf("a redirect elsewhere: %d", resp.StatusCode)
			}

			// The page's commands and its session aren't at the preview's address, or for it.
			mine := map[string]string{"Origin": c.p.origin, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty", own[0]: own[1], TokenHeader: c.s.token}
			if body, _ := io.ReadAll(c.at("POST", invokePath, mine).Body); string(body) != "app "+invokePath {
				t.Errorf("a command at the preview's origin: %q", body)
			}
			b := c.s.Bootstrap()
			c.open("b") // Bootstrap ended the first
			if resp := c.at("GET", "/", frame(BootHeader, b.Boot)); resp.StatusCode != 401 || resp.Header.Get("Set-Cookie") != "" {
				t.Errorf("a bootstrap value at the preview's origin: %d", resp.StatusCode)
			}
			if resp := c.do("POST", invokePath, `{"command":"allowed"}`, c.good("Origin", c.p.origin, "Sec-Fetch-Site", "cross-site")); resp.StatusCode != 403 {
				t.Errorf("a command from the preview: %d", resp.StatusCode)
			}
			if resp := c.do("POST", invokePath, `{"command":"allowed"}`, c.good()); resp.StatusCode != 200 {
				t.Errorf("the page's own session ended: %d", resp.StatusCode)
			}
		})
	}
}

func TestPreviewEndsAtOnce(t *testing.T) {
	for way, key := range ways {
		t.Run(way, func(t *testing.T) {
			for name, end := range map[string]func(previewed){
				"ended":    func(c previewed) { c.p.End("a") },
				"replaced": func(c previewed) { c.p.Open("b", time.Now().Add(time.Hour), target(t)) },
				"new page": func(c previewed) { c.s.Bootstrap() },
				"closed":   func(c previewed) { c.s.Close() },
			} {
				t.Run(name, func(t *testing.T) {
					c := startPreviews(t, key)
					_, own := c.open("a")
					ws, err := c.dial(c.p.origin, own, c.ticket(own), "vite-hmr")
					if err != nil {
						t.Fatal(err)
					}
					defer ws.Close()
					if _, m, err := ws.ReadMessage(); err != nil || string(m) != "update" || ws.Subprotocol() != "vite-hmr" {
						t.Fatalf("control: %q %v %q", m, err, ws.Subprotocol())
					}
					c.p.End("other")
					if c.at("GET", "/", frame(own[0], own[1])).StatusCode != 200 {
						t.Fatal("the end of another preview ended this one")
					}
					end(c)
					ws.SetReadDeadline(time.Now().Add(5 * time.Second))
					if _, _, err := ws.ReadMessage(); err == nil || strings.Contains(err.Error(), "timeout") {
						t.Errorf("the WebSocket goes on: %v", err)
					}
					if name != "closed" && c.at("GET", "/", frame(own[0], own[1])).StatusCode != 401 {
						t.Error("the preview goes on")
					}
				})
			}
			c := startPreviews(t, key)
			launch, _ := c.p.Open("a", time.Now().Add(-time.Second), target(t))
			if resp := c.at("GET", strings.TrimPrefix(launch, c.p.origin), frame()); resp.StatusCode != 403 {
				t.Errorf("an expired preview opened: %d", resp.StatusCode)
			}
		})
	}
}

// TestDroppedPreviewCookie: the page hears why its frame is empty, as from Pylon.
func TestDroppedPreviewCookie(t *testing.T) {
	for way, key := range ways {
		c := startPreviews(t, key)
		c.open("a")
		resp := c.at("GET", previewOpened, frame())
		body, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != 401 || !strings.Contains(string(body), `{type:"workfort.preview.failed",code:"cookie_dropped"},"`+c.s.origin+`"`) {
			t.Errorf("%s: %d %s", way, resp.StatusCode, body)
		}
	}
	if k := previewCookie("x"); !k.Secure || !k.Partitioned || !k.HttpOnly || k.SameSite != http.SameSiteNoneMode || k.Domain != "" {
		t.Errorf("%s", k)
	}
	for system, want := range map[string]bool{"windows": false, "android": false, "linux": true, "darwin": true} {
		if usesKey(system) != want {
			t.Errorf("%s: key %v", system, !want)
		}
	}
}

// TestPreviewKeyIsForNativeCodeOnly: neither the page nor its JSON gets it.
func TestPreviewKeyIsForNativeCodeOnly(t *testing.T) {
	c := startPreviews(t, true)
	b := c.s.Bootstrap()
	out, _ := json.Marshal(b)
	if b.PreviewKey != c.p.key || strings.Contains(string(out)+b.String()+PreviewScript(b.PreviewOrigin), c.p.key) {
		t.Error("the key leaves native code")
	}
}
