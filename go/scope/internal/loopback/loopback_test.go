// SPDX-License-Identifier: Apache-2.0

package loopback

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/httpx"
)

// client is a program that connects to the port itself and can forge any header.
type client struct {
	t    *testing.T
	s    *Server
	addr string
}

func start(t *testing.T) client {
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, n := range []string{TokenHeader, BootHeader, "Cookie"} {
			if r.Header.Get(n) != "" {
				t.Errorf("%s reached the handler", n)
			}
		}
		switch r.URL.Path {
		case "/ws":
			if strings.Contains(r.Header.Get("Sec-WebSocket-Protocol"), TokenProtocol) {
				t.Error("the token reached the handler")
			}
			if c, err := httpx.Upgrade(w, r); err == nil {
				defer c.Close()
				c.WriteMessage(websocket.TextMessage, []byte("live"))
				c.ReadMessage() // until the caller or the server ends it
			}
		case "/away":
			http.Redirect(w, r, "https://attacker.invalid/", http.StatusFound)
		case "/open":
			w.Header().Set("Access-Control-Allow-Origin", "*")
			w.Header().Set("Content-Security-Policy", "default-src *")
			io.WriteString(w, "ok")
		default:
			body, _ := io.ReadAll(r.Body)
			io.WriteString(w, r.Method+" "+r.URL.RequestURI()+" "+string(body))
		}
	})
	s, err := Start(next, func(_ context.Context, command string, _ json.RawMessage) (any, error) { return command, nil }, "allowed")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	_, port, _ := net.SplitHostPort(s.host)
	return client{t, s, "127.0.0.1:" + port}
}

func (c client) do(method, path, body string, h map[string]string) *http.Response {
	c.t.Helper()
	r, _ := http.NewRequest(method, "http://"+c.addr+path, strings.NewReader(body))
	r.Host = c.s.host
	for k, v := range h {
		if k == "Host" {
			r.Host = v
		} else if v != "" {
			r.Header.Set(k, v)
		}
	}
	resp, err := http.DefaultTransport.RoundTrip(r)
	if err != nil {
		c.t.Fatal(err)
	}
	data, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	resp.Body = io.NopCloser(strings.NewReader(string(data)))
	return resp
}

// good is what the main page's fetch sends; change overrides single headers.
func (c client) good(change ...string) map[string]string {
	h := map[string]string{
		"Origin": c.s.origin, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty",
		"Cookie": CookieName + "=" + c.s.cookie, TokenHeader: c.s.token,
	}
	for i := 0; i < len(change); i += 2 {
		h[change[i]] = change[i+1]
	}
	return h
}

func TestRequests(t *testing.T) {
	c := start(t)
	other := "http://127.0.0.1:1"
	for name, x := range map[string]struct {
		header map[string]string
		want   int
	}{
		"control: the page":              {c.good(), 200},
		"control: a script of the page":  {c.good(TokenHeader, "", "Sec-Fetch-Dest", "script"), 200},
		"control: a reload":              {c.good(TokenHeader, "", "Origin", "", "Sec-Fetch-Dest", "document", "Sec-Fetch-Site", "none"), 200},
		"a local client":                 {nil, 401},
		"a local client forging headers": {c.good("Cookie", "", TokenHeader, ""), 401},
		"wrong cookie":                   {c.good("Cookie", CookieName+"=x"), 401},
		"two cookies":                    {c.good("Cookie", CookieName+"=x; "+CookieName+"="+c.s.cookie), 401},
		"cookie alone":                   {c.good(TokenHeader, ""), 401},
		"token alone":                    {c.good("Cookie", ""), 401},
		"wrong token":                    {c.good(TokenHeader, "x"), 401},
		"by address":                     {c.good("Host", c.addr), 421},
		"localhost":                      {c.good("Host", "localhost:"+strings.Split(c.addr, ":")[1]), 421},
		"rebound name":                   {c.good("Host", "attacker.invalid"), 421},
		"another port's origin":          {c.good("Origin", other, "Sec-Fetch-Site", "same-site"), 403},
		"opaque origin":                  {c.good("Origin", "null", "Sec-Fetch-Site", "cross-site"), 403},
		"foreign script tag":             {c.good("Origin", "", TokenHeader, "", "Sec-Fetch-Dest", "script", "Sec-Fetch-Site", "cross-site"), 403},
		"no fetch metadata":              {c.good("Sec-Fetch-Site", ""), 403},
		"a frame of our own page":        {c.good(TokenHeader, "", "Origin", "", "Sec-Fetch-Dest", "iframe"), 403},
		"a service worker":               {c.good(TokenHeader, "", "Origin", "", "Sec-Fetch-Dest", "serviceworker"), 403},
		"a foreign link":                 {c.good(TokenHeader, "", "Origin", "", "Sec-Fetch-Dest", "document", "Sec-Fetch-Site", "cross-site"), 403},
	} {
		if name == "by address" && runtime.GOOS == "darwin" {
			continue // the address is the name there: see hostName
		}
		t.Run(name, func(t *testing.T) {
			if resp := c.do("GET", "/x?limit=2", "", x.header); resp.StatusCode != x.want {
				t.Errorf("status %d, want %d", resp.StatusCode, x.want)
			} else if resp.Header.Get("Access-Control-Allow-Origin") != "" {
				t.Error("the server allows another origin")
			}
		})
	}
	resp := c.do("POST", "/x?q=1", "body", c.good())
	if got, _ := io.ReadAll(resp.Body); string(got) != "POST /x?q=1 body" {
		t.Errorf("the handler saw %q", got)
	}
	if got := c.do("OPTIONS", "/x", "", map[string]string{"Origin": other, "Access-Control-Request-Method": "POST"}); got.StatusCode != 403 {
		t.Errorf("preflight: %d", got.StatusCode)
	}
}

func TestBootstrap(t *testing.T) {
	c := start(t)
	first := map[string]string{BootHeader: c.s.Bootstrap().Boot, "Sec-Fetch-Site": "none", "Sec-Fetch-Dest": "document"}
	b := c.s.Bootstrap()
	if got := c.do("GET", "/", "", first); got.StatusCode != 401 {
		t.Errorf("a replaced value: %d", got.StatusCode)
	}
	h := map[string]string{BootHeader: b.Boot, "Sec-Fetch-Site": "none", "Sec-Fetch-Dest": "document"}
	got := c.do("GET", "/", "", h)
	set := got.Header.Get("Set-Cookie")
	if got.StatusCode != 200 || !strings.Contains(set, "HttpOnly") || !strings.Contains(set, "SameSite=Strict") {
		t.Fatalf("control: %d, cookie flags in %d bytes", got.StatusCode, len(set))
	}
	if got := c.do("GET", "/", "", h); got.StatusCode != 401 || got.Header.Get("Set-Cookie") != "" {
		t.Errorf("used twice: %d", got.StatusCode)
	}
	// WebKit's reload repeats the header; the cookie is what counts then.
	h["Cookie"] = CookieName + "=" + c.s.cookie
	if got := c.do("GET", "/", "", h); got.StatusCode != 200 || got.Header.Get("Set-Cookie") != "" {
		t.Errorf("a reload: %d", got.StatusCode)
	}
	h["Cookie"] = CookieName + "=x"
	if got := c.do("GET", "/", "", h); got.StatusCode != 401 {
		t.Errorf("a reload with a wrong cookie: %d", got.StatusCode)
	}
	if got := c.do("GET", "/", "", map[string]string{BootHeader: "x", "Sec-Fetch-Site": "none", "Sec-Fetch-Dest": "document"}); got.StatusCode != 401 {
		t.Errorf("wrong value: %d", got.StatusCode)
	}
	// A new launch knows nothing of the old one.
	next := start(t)
	stale := c.good("Origin", next.s.origin)
	if got := next.do("GET", "/x", "", stale); got.StatusCode != 401 {
		t.Errorf("credentials of the last launch: %d", got.StatusCode)
	}
}

func TestWebSocket(t *testing.T) {
	c := start(t)
	dial := func(h map[string]string, protocols ...string) (*websocket.Conn, string, error) {
		header := http.Header{"Host": {c.s.host}}
		for k, v := range h {
			if v != "" && k != TokenHeader {
				header.Set(k, v)
			}
		}
		d := websocket.Dialer{Subprotocols: protocols}
		ws, _, err := d.Dial("ws://"+c.addr+"/ws", header)
		if err != nil {
			return nil, "", err
		}
		t.Cleanup(func() { ws.Close() })
		_, data, err := ws.ReadMessage()
		return ws, string(data), err
	}
	token := []string{Protocol, TokenProtocol + c.s.token}
	open, got, err := dial(c.good(), token...)
	if err != nil || got != "live" || open.Subprotocol() != Protocol {
		t.Fatalf("control: %q, %v", got, err)
	}
	for name, x := range map[string]struct {
		header    map[string]string
		protocols []string
	}{
		"no token":       {c.good(), nil},
		"wrong token":    {c.good(), []string{TokenProtocol + "x"}},
		"no cookie":      {c.good("Cookie", ""), token},
		"foreign origin": {c.good("Origin", "http://127.0.0.1:1"), token},
		"no origin":      {c.good("Origin", ""), token},
		"foreign site":   {c.good("Sec-Fetch-Site", "same-site"), token},
	} {
		if _, _, err := dial(x.header, x.protocols...); err == nil {
			t.Errorf("%s: connected", name)
		}
	}
	c.s.Close()
	open.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, _, err := open.ReadMessage(); err == nil || errors.Is(err, os.ErrDeadlineExceeded) {
		t.Errorf("open after Close: %v", err)
	}
}

func TestAnswers(t *testing.T) {
	c := start(t)
	open := c.do("GET", "/open", "", c.good())
	if open.StatusCode != 200 || open.Header.Get("Access-Control-Allow-Origin") != "" || open.Header.Get("Content-Security-Policy") != policy(runtime.GOOS, csp) {
		t.Errorf("a service changed the rules: %v", open.Header)
	}
	if away := c.do("GET", "/away", "", c.good()); away.StatusCode != 502 || away.Header.Get("Location") != "" {
		t.Errorf("a redirect out: %d", away.StatusCode)
	}
	// An <img> may go to the storage; nothing goes there with the token.
	img := c.do("GET", "/away", "", c.good(TokenHeader, "", "Sec-Fetch-Dest", "image"))
	if img.StatusCode != 302 || img.Header.Get("Location") == "" {
		t.Errorf("an image in the storage: %d", img.StatusCode)
	}
	if b := c.s.Bootstrap(); strings.Contains(fmt.Sprintf("%v %+v %#v %s", b, b, b, b), b.Boot) {
		t.Error("a printed Bootstrap shows its secret")
	}
	for body, want := range map[string]int{`{"command":"allowed"}`: 200, `{"command":"sudo_approval_answer"}`: 403, `{`: 400} {
		if got := c.do("POST", invokePath, body, c.good()); got.StatusCode != want {
			t.Errorf("%s: %d, want %d", body, got.StatusCode, want)
		}
	}
	if got := c.do("POST", invokePath, `{"command":"allowed"}`, c.good(TokenHeader, "")); got.StatusCode != 401 {
		t.Errorf("a command without the token: %d", got.StatusCode)
	}
}

// macOS 15 finds no name under .localhost. Everywhere else a launch has its own.
func TestHostName(t *testing.T) {
	if got := hostName("darwin"); got != "127.0.0.1" {
		t.Error(got)
	}
	for _, system := range []string{"linux", "windows", "android"} {
		a, b := hostName(system), hostName(system)
		if a == b || len(a) != len("wf-.localhost")+32 || !strings.HasPrefix(a, "wf-") || !strings.HasSuffix(a, ".localhost") {
			t.Errorf("%s: %q, %q", system, a, b)
		}
	}
}

// On Windows the page can't even ask for a new window.
func TestPolicy(t *testing.T) {
	for system, want := range map[string]bool{"windows": true, "linux": false, "darwin": false, "android": false} {
		got := policy(system, csp)
		_, sandbox, found := strings.Cut(got, "; sandbox ")
		if !strings.HasPrefix(got, csp) || found != want || strings.Contains(sandbox, "popups") || strings.Contains(sandbox, "top-navigation") {
			t.Errorf("%s: %s", system, got)
		}
	}
}
