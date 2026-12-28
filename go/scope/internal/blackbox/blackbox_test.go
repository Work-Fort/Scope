// SPDX-License-Identifier: Apache-2.0

// Package blackbox holds the web server's contract, checked over HTTP and
// WebSockets against the built binaries: always Go's, and Rust's when
// SCOPE_RUST_SERVER names it or target/debug/scope-server was built.
package blackbox

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/store"
	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
)

type target struct{ name, bin string }

var targets []target

func TestMain(m *testing.M) { os.Exit(run(m)) }

func run(m *testing.M) int {
	dir, err := os.MkdirTemp("", "scope-blackbox")
	if err != nil {
		panic(err)
	}
	defer os.RemoveAll(dir)
	bin := filepath.Join(dir, "scope-server")
	if out, err := exec.Command("go", "build", "-race", "-o", bin, "../../cmd/scope-server").CombinedOutput(); err != nil {
		fmt.Printf("build: %v\n%s", err, out)
		return 1
	}
	targets = []target{{"go", bin}}
	rust := os.Getenv("SCOPE_RUST_SERVER")
	if rust == "" {
		if p, _ := filepath.Abs("../../../../target/debug/scope-server"); p != "" {
			if _, err := os.Stat(p); err == nil {
				rust = p
			}
		}
	}
	if rust != "" {
		targets = append(targets, target{"rust", rust})
	} else {
		fmt.Println("no Rust scope-server: only the Go one is checked (cargo build -p scope-server)")
	}
	return m.Run()
}

func each(t *testing.T, f func(t *testing.T, tg target)) {
	for _, tg := range targets {
		t.Run(tg.name, func(t *testing.T) { t.Parallel(); f(t, tg) })
	}
}

type instance struct {
	t             *testing.T
	tg            target
	dir, addr, db string
	metrics       string
	cmd           *exec.Cmd
	log           bytes.Buffer
}

func freeAddr(t *testing.T) string {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().String()
}

const index = "<!doctype html><title>shell</title>"

// start runs a server on the given forts (YAML below "forts:").
func start(t *testing.T, tg target, forts string) *instance {
	i := &instance{t: t, tg: tg, dir: t.TempDir(), addr: freeAddr(t), metrics: freeAddr(t)}
	i.db = filepath.Join(i.dir, "scope.db")
	for name, content := range map[string]string{
		"web/shell/dist/index.html":    index,
		"web/shell/dist/assets/app.js": "export default 1",
		"workfort/config.yaml":         fmt.Sprintf("listen: %s\ndatabase: %s\nforts:\n%s", i.addr, i.db, forts),
	} {
		p := filepath.Join(i.dir, name)
		if err := errorsOf(os.MkdirAll(filepath.Dir(p), 0o755), os.WriteFile(p, []byte(content), 0o644)); err != nil {
			t.Fatal(err)
		}
	}
	i.up()
	t.Cleanup(i.down)
	return i
}

func errorsOf(errs ...error) error {
	for _, e := range errs {
		if e != nil {
			return e
		}
	}
	return nil
}

func (i *instance) up() {
	i.t.Helper()
	i.cmd = exec.Command(i.tg.bin, "--metrics-listen-addr", i.metrics)
	i.cmd.Dir = i.dir
	i.cmd.Env = append(os.Environ(), "XDG_CONFIG_HOME="+i.dir, "XDG_DATA_HOME="+i.dir, "RUST_LOG=info")
	i.cmd.Stdout, i.cmd.Stderr = &i.log, &i.log
	if err := i.cmd.Start(); err != nil {
		i.t.Fatal(err)
	}
	i.eventually("start", func() bool {
		resp, err := http.Get("http://" + i.addr + "/v1/health")
		if err == nil {
			resp.Body.Close()
		}
		return err == nil && resp.StatusCode == 200
	})
}

func (i *instance) down() {
	if i.cmd == nil {
		return
	}
	i.cmd.Process.Signal(syscall.SIGTERM)
	timer := time.AfterFunc(5*time.Second, func() { i.cmd.Process.Kill() })
	i.cmd.Wait()
	timer.Stop()
	i.cmd = nil
	if strings.Contains(i.log.String(), "DATA RACE") {
		i.t.Error("data race in the server")
	}
	if i.t.Failed() {
		i.t.Logf("server log:\n%s", i.log.String())
	}
}

func (i *instance) eventually(what string, f func() bool) {
	i.t.Helper()
	for end := time.Now().Add(20 * time.Second); !f(); time.Sleep(50 * time.Millisecond) {
		if time.Now().After(end) {
			i.t.Fatalf("%s: not within 20 s", what)
		}
	}
}

type reply struct {
	status int
	header http.Header
	body   string
}

func (i *instance) do(method, path, body string, h ...string) reply {
	i.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	r, err := http.NewRequestWithContext(ctx, method, "http://"+i.addr+path, strings.NewReader(body))
	if err != nil {
		i.t.Fatal(err)
	}
	for n := 0; n < len(h); n += 2 {
		r.Header.Set(h[n], h[n+1])
	}
	resp, err := http.DefaultTransport.RoundTrip(r)
	if err != nil {
		i.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	return reply{resp.StatusCode, resp.Header, string(b)}
}

// page is do as the shell's own page does it, signed in with cookie.
func (i *instance) page(method, path, body, cookie string) reply {
	i.t.Helper()
	return i.do(method, path, body, "Cookie", cookie, "Origin", "http://"+i.addr, "Content-Type", "application/json")
}

func (i *instance) want(status int, method, path, body string, h ...string) reply {
	i.t.Helper()
	r := i.do(method, path, body, h...)
	if r.status != status {
		i.t.Fatalf("%s %s: %d %q, want %d", method, path, r.status, r.body, status)
	}
	return r
}

const messages = "/forts/default/api/sharkfin/api/v1/messages?limit=2&q=a%2Fb"

func web(t *testing.T, tg target) (*instance, *testfort.Fort, string) {
	f := testfort.New(t)
	i := start(t, tg, fmt.Sprintf("  default:\n    local: true\n    pylon: %q\n    passport_url: %q\n", f.URL, f.URL+"/passport"))
	c := f.SignIn("admin")
	i.eventually("the services", func() bool { return i.do("GET", messages, "", "Cookie", c).status == 200 })
	f.Take()
	return i, f, c
}

func same(t *testing.T, got, want any, what string) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s: got %+v, want %+v", what, got, want)
	}
}

func object(t *testing.T, s string) (v map[string]any) {
	t.Helper()
	if err := json.Unmarshal([]byte(s), &v); err != nil {
		t.Fatalf("%v: %q", err, s)
	}
	return v
}

func TestSessions(t *testing.T) {
	each(t, func(t *testing.T, tg target) {
		i, f, good := web(t, tg)
		r := i.want(200, "GET", messages, "", "Cookie", good, "Authorization", "Bearer mine", "X-Probe", "kept")
		same(t, r.body, "GET /sf/api/v1/messages?limit=2&q=a%2Fb ", "path and query")
		same(t, f.Take(), []testfort.Seen{{Method: "GET", Path: "/sf/api/v1/messages?limit=2&q=a%2Fb", Bearer: "sf-admin", Probe: "kept"}}, "the backend's request")
		for _, p := range []string{"/api/session", "/forts/default/api/session"} {
			got := object(t, i.want(200, "GET", p, "", "Cookie", good).body)
			if got["authenticated"] != true || got["role"] != "admin" {
				t.Errorf("%s: %v", p, got)
			}
			same(t, object(t, i.want(200, "GET", p, "").body), map[string]any{"authenticated": false}, "no cookie")
			same(t, object(t, i.want(200, "GET", p, "", "Cookie", testfort.Cookie+"forged").body), map[string]any{"authenticated": false}, "forged cookie")
		}
		denied := func(what string, h ...string) {
			t.Helper()
			i.want(401, "GET", messages, "", h...)
			if got := f.Take(); len(got) != 1 || got[0].Bearer != "" || got[0].Cookie != "" {
				t.Errorf("%s: the backend saw %+v, want no credentials", what, got)
			}
		}
		denied("missing")
		denied("invalid", "Cookie", testfort.Cookie+"forged")
		denied("a token of the caller's own", "Authorization", "Bearer sf-admin")
		bob := f.SignIn("bob")
		f.Revoke()
		denied("revoked before its first use", "Cookie", bob)
		i.want(401, "GET", messages, "", "Cookie", good) // revoked while in use
		same(t, object(t, i.want(200, "GET", "/api/session", "", "Cookie", good).body), map[string]any{"authenticated": false}, "revoked session")
	})
}

func TestForts(t *testing.T) {
	each(t, func(t *testing.T, tg target) {
		i, f, good := web(t, tg)
		names := func(cookie string) (out []string) {
			for _, s := range object(t, i.want(200, "GET", "/api/services", "", "Cookie", cookie).body)["services"].([]any) {
				out = append(out, s.(map[string]any)["name"].(string))
			}
			slices.Sort(out)
			return out
		}
		same(t, names(good), []string{"admin-only", "sharkfin"}, "an admin's services")
		same(t, names(f.SignIn("bob")), []string{"sharkfin"}, "a user's services")
		i.want(502, "GET", "/forts/default/api/hosted/api/v1/messages", "", "Cookie", good)
		i.want(502, "GET", "/forts/default/api/nothing/x", "", "Cookie", good)
		same(t, len(f.Take()), 0, "requests of unknown services")
		// Rust passes this on without a token, Go refuses it.
		for _, p := range []string{messages, "/forts/default/api/auth/v1/token"} {
			if r := i.do("GET", strings.Replace(p, "default", "other", 1), "", "Cookie", good); r.status < 400 || strings.Contains(r.body, "sf-admin") {
				t.Errorf("another fort: %d %q", r.status, r.body)
			}
		}
		for _, r := range f.Take() {
			if r.Bearer != "" || r.Cookie != "" {
				t.Errorf("credentials reached another fort: %+v", r)
			}
		}
		same(t, object(t, i.want(200, "GET", "/forts/default/api/theme", "", "Cookie", good).body), map[string]any{"theme": "reef"}, "theme")
	})
}

func TestCeremonyOrigins(t *testing.T) {
	each(t, func(t *testing.T, tg target) {
		i, f, good := web(t, tg)
		const path = "/forts/default/api/ceremony-origins"
		for _, origins := range [][]string{{"https://one.example"}, {"https://two.example", "https://three.example"}} {
			f.SetOrigins(origins...)
			r := i.want(200, "GET", path, "", "Cookie", good)
			for _, o := range origins {
				if !strings.Contains(r.body, o) {
					t.Errorf("%q lacks %s right after the change", r.body, o)
				}
			}
			if strings.Contains(r.body, "one.example") != (origins[0] == "https://one.example") {
				t.Errorf("an old origin: %q", r.body)
			}
			same(t, r.header.Get("Cache-Control"), "no-store", "Cache-Control")
		}
	})
}

// TestSameAnswers compares the two servers' whole answers.
func TestSameAnswers(t *testing.T) {
	if len(targets) < 2 {
		t.Skip("needs the Rust server")
	}
	type call struct{ method, path, body, kind string }
	calls := []call{
		{"GET", "/", "", ""}, {"GET", "/index.html", "", ""}, {"GET", "/assets/app.js", "", ""}, {"GET", "/chat/general", "", ""},
		{"HEAD", "/", "", ""}, {"POST", "/", "", ""}, {"GET", "/api/forts", "", ""}, {"POST", "/api/forts", "", ""},
		{"GET", "/api/services", "", ""}, {"GET", "/forts/default/api/services", "", ""}, {"GET", "/forts/default/api/session", "", ""},
		{"GET", "/forts/default/api/ceremony-origins", "", ""}, {"GET", "/forts/default/api/theme", "", ""},
		{"GET", "/api/notifications", "", ""}, {"GET", "/api/notifications?limit=x", "", "status"},
		{"PUT", "/api/preferences/sharkfin", `{"level":"mute"}`, ""}, {"GET", "/api/preferences/sharkfin", "", ""}, {"GET", "/api/preferences/none", "", ""},
		{"POST", "/api/notifications/read", `{"up_to_id":5}`, ""}, {"POST", "/api/notifications/9/read", "", ""}, {"POST", "/api/notifications/x/read", "", "status"},
		{"GET", messages, "", ""}, {"POST", "/forts/default/api/sharkfin/api/v1/messages", `{"a":1}`, ""},
		{"PUT", "/forts/default/api/sharkfin/x", "1", ""}, {"PATCH", "/forts/default/api/sharkfin/x", "1", ""}, {"DELETE", "/forts/default/api/sharkfin/x?y=1", "", ""},
		{"GET", "/forts/default/api/auth/v1/token", "", ""}, {"GET", "/forts/default/api/hosted/x", "", "status"},
		{"GET", "/forts/default/api/sharkfin/api/v1/moved", "", ""},
		{"DELETE", "/forts/default/api/admin/services", "", "status"}, {"GET", "/forts/default/api/admin/services/..", "", "status"},
		{"GET", "/v1/health", "", ""},
	}
	var got [2][]string
	for n, tg := range targets {
		i, f, good := web(t, tg)
		for _, c := range calls {
			r := i.page(c.method, c.path, c.body, good)
			line := fmt.Sprintf("%s %s: %d", c.method, c.path, r.status)
			if c.kind != "status" {
				body := strings.ReplaceAll(r.body, f.URL, "FORT")
				var v any
				if json.Unmarshal([]byte(body), &v) == nil {
					b, _ := json.Marshal(v) // key order doesn't count
					body = string(b)
				}
				kind, _, _ := strings.Cut(r.header.Get("Content-Type"), ";")
				line += fmt.Sprintf(" %s [%s] location=%s upload=%s", body, kind, r.header.Get("Location"), r.header.Get("X-Upload"))
			}
			got[n] = append(got[n], line)
		}
	}
	for n := range got[0] {
		if got[0][n] != got[1][n] {
			t.Errorf("go:   %s\nrust: %s", got[0][n], got[1][n])
		}
	}
}

func TestUploadsAndStreams(t *testing.T) {
	each(t, func(t *testing.T, tg target) {
		i, f, good := web(t, tg)
		big := strings.Repeat("0123456789abcdef", 40<<16) // 40 MiB: over the limit for buffered bodies
		r := i.want(201, "POST", "/forts/default/api/sharkfin/api/v1/channels/c/attachments", big, "Cookie", good, "Content-Type", "application/octet-stream")
		if !strings.Contains(r.body, fmt.Sprint(len(big))) || r.header.Get("X-Upload") != "kept" {
			t.Errorf("upload: %q", r.body)
		}
		if got := f.Take(); len(got) != 1 || got[0].Bearer != "sf-admin" || !strings.HasPrefix(got[0].Body, fmt.Sprint(len(big))) {
			t.Errorf("the backend saw %+v", got)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		req, _ := http.NewRequestWithContext(ctx, "GET", "http://"+i.addr+"/forts/default/api/sharkfin/api/v1/events", nil)
		req.Header.Set("Cookie", good)
		resp, err := http.DefaultTransport.RoundTrip(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		first := make([]byte, 13)
		if _, err := io.ReadFull(resp.Body, first); err != nil || string(first) != "data: first\n\n" {
			t.Errorf("event stream: %q, %v", first, err)
		}
		same(t, resp.Header.Get("Content-Type"), "text/event-stream", "event stream type")
	})
}

func (i *instance) dial(path, cookie string) *websocket.Conn {
	i.t.Helper()
	h := http.Header{"Origin": {"http://" + i.addr}}
	if cookie != "" {
		h.Set("Cookie", cookie)
	}
	c, _, err := websocket.DefaultDialer.Dial("ws://"+i.addr+path, h)
	if err != nil {
		i.t.Fatalf("%s: %v", path, err)
	}
	i.t.Cleanup(func() { c.Close() })
	c.SetReadDeadline(time.Now().Add(15 * time.Second))
	return c
}

func TestWebSockets(t *testing.T) {
	each(t, func(t *testing.T, tg target) {
		i, f, good := web(t, tg)
		for _, path := range []string{"/forts/default/ws/sharkfin/api/v1/ws", "/forts/default/api/sharkfin/api/v1/ws"} {
			c := i.dial(path, good)
			for kind, text := range map[int]string{websocket.TextMessage: "text ✓", websocket.BinaryMessage: "\x00\xff"} {
				c.WriteMessage(kind, []byte(text))
				if k, got, err := c.ReadMessage(); err != nil || k != kind || string(got) != text {
					t.Errorf("%s: %d %q %v", path, k, got, err)
				}
			}
			c.WriteMessage(websocket.TextMessage, []byte("bye"))
			if _, _, err := c.ReadMessage(); err == nil {
				t.Errorf("%s: still open", path)
			} else {
				t.Logf("%s: %v", path, err)
			}
			if got := f.Take(); len(got) != 1 || got[0].Bearer != "sf-admin" || got[0].Cookie != "" {
				t.Errorf("the backend saw %+v", got)
			}
			// Refused by the backend: the page learns the status from the close code.
			_, _, err := i.dial(path, testfort.Cookie+"forged").ReadMessage()
			if !websocket.IsCloseError(err, 4401) {
				t.Errorf("%s without a session: %v", path, err)
			}
			f.Take()
		}
	})
}

func TestShellPush(t *testing.T) {
	each(t, func(t *testing.T, tg target) {
		i, f, good := web(t, tg)
		c := i.dial("/ws/shell", good)
		next := func(kind string) (data any) {
			t.Helper()
			for {
				_, b, err := c.ReadMessage()
				if err != nil {
					t.Fatalf("waiting for %s: %v", kind, err)
				}
				if m := object(t, string(b)); m["type"] == kind {
					return m["data"]
				}
			}
		}
		same(t, len(next("services_changed").([]any)), 2, "services")
		next("service_badges")

		i.eventually("a notification stream", func() bool { return f.Notify(`{"type":"ping"}`) > 0 })
		f.Notify(`{"title":"Hello","body":"b","urgency":"critical","channel":"general","id":"41","sent_at":"2026-01-02T03:04:05Z"}`)
		n := next("notification").(map[string]any)
		if n["title"] != "Hello" || n["service"] != "sharkfin" || n["urgency"] != "critical" || n["created_at"] != "2026-01-02T03:04:05Z" {
			t.Errorf("notification: %v", n)
		}
		f.Notify(`{"type":"badge","count":3}`)
		same(t, next("service_badge"), any(map[string]any{"service": "sharkfin", "count": 3.0}), "badge")

		list := object(t, i.want(200, "GET", "/api/notifications", "", "Cookie", good).body)
		if list["unread"] != 1.0 || len(list["notifications"].([]any)) != 1 || len(list["critical"].([]any)) != 1 {
			t.Errorf("the bell: %v", list)
		}
		// "Mark all read" leaves critical ones; opening one reads it everywhere.
		same(t, i.page("POST", "/api/notifications/read", `{"up_to_id":99}`, good).status, 200, "mark all")
		same(t, object(t, i.page("GET", "/api/notifications", "", good).body)["unread"], any(1.0), "unread after mark all")
		same(t, i.page("POST", fmt.Sprintf("/api/notifications/%v/read", n["id"]), "", good).status, 200, "mark one")
		same(t, next("notifications_read"), any(map[string]any{"read_ids": []any{n["id"]}}), "read")

		// Dismissed at the service: read here.
		f.Notify(`{"title":"Second","channel":"general","id":"42"}`)
		n = next("notification").(map[string]any)
		f.Notify(`{"type":"dismiss","channel":"general","up_to_id":"42"}`)
		same(t, next("notifications_read"), any(map[string]any{"read_ids": []any{n["id"]}}), "dismissed")
		same(t, object(t, i.page("GET", "/api/notifications", "", good).body)["unread"], any(0.0), "unread at the end")
	})
}

func TestProxiedWebSocketOrigin(t *testing.T) {
	each(t, func(t *testing.T, tg target) {
		i, f, good := web(t, tg)
		own := "http://" + i.addr
		const evil = "https://evil.example"
		alice := f.SignIn("alice") // whose cookie no token is cached for
		before := f.Exchanged()
		for _, path := range []string{"/forts/default/ws/sharkfin/api/v1/ws", "/forts/default/api/sharkfin/api/v1/ws", "/forts/default/ws/none/x"} {
			for _, h := range []http.Header{
				{}, {"Sec-Fetch-Site": {"same-origin"}}, {"Origin": {evil}}, {"Origin": {evil}, "Sec-Fetch-Site": {"same-origin"}},
				{"Origin": {"null"}}, {"Origin": {"http://127.0.0.1:1"}}, {"Origin": {own, evil}},
				{"Origin": {own}, "Sec-Fetch-Site": {"same-site"}}, {"Origin": {own}, "Sec-Fetch-Site": {"cross-site"}},
			} {
				h.Set("Cookie", alice)
				same(t, i.open(path, h), 403, fmt.Sprint(path, " with ", h))
			}
		}
		same(t, f.Exchanged()-before, 0, "token exchanges")
		same(t, len(f.Take()), 0, "requests the services saw")
		for _, path := range []string{"/forts/default/ws/sharkfin/api/v1/ws", "/forts/default/api/sharkfin/api/v1/ws"} {
			for _, h := range []http.Header{{"Origin": {own}}, {"Origin": {own}, "Sec-Fetch-Site": {"same-origin"}}} {
				h.Set("Cookie", good)
				same(t, i.open(path, h), 101, fmt.Sprint(path, " with ", h))
			}
		}
	})
}

// upgrade tries to open /ws/shell and returns the status.
func (i *instance) upgrade(cookie, origin string) int {
	i.t.Helper()
	h := http.Header{}
	for k, v := range map[string]string{"Cookie": cookie, "Origin": origin} {
		if v != "" {
			h.Set(k, v)
		}
	}
	return i.open("/ws/shell", h)
}

// open tries to open a WebSocket and returns the status.
func (i *instance) open(path string, h http.Header) int {
	i.t.Helper()
	c, resp, err := websocket.DefaultDialer.Dial("ws://"+i.addr+path, h)
	if err == nil {
		c.Close()
	}
	if resp == nil {
		i.t.Fatal(err)
	}
	return resp.StatusCode
}

var userRoutes = [][2]string{{"GET", "/api/notifications"}, {"POST", "/api/notifications/read"}, {"POST", "/api/notifications/1/read"},
	{"GET", "/api/preferences/sharkfin"}, {"PUT", "/api/preferences/sharkfin"}}

func TestStrangersAndOtherOrigins(t *testing.T) {
	each(t, func(t *testing.T, tg target) {
		i, f, good := web(t, tg)
		own := "http://" + i.addr
		for _, c := range []string{"", testfort.Cookie + "forged"} {
			for _, x := range userRoutes {
				i.want(401, x[0], x[1], "", "Cookie", c) // before anything else is looked at
				i.want(401, x[0], x[1], "{}", "Cookie", c, "Origin", own, "Content-Type", "application/json", "X-User-Id", "user-admin")
			}
			same(t, i.upgrade(c, own), 401, "/ws/shell of a stranger")
			same(t, i.upgrade(c, ""), 401, "/ws/shell of a stranger without an origin")
		}
		const evil = "https://evil.example"
		for _, o := range []string{"", evil, "null", "http://127.0.0.1:1"} {
			same(t, i.upgrade(good, o), 403, "/ws/shell from "+o)
		}
		for _, x := range []struct {
			status int
			h      []string
		}{
			{403, nil}, {403, []string{"Origin", evil}}, {403, []string{"Origin", evil, "Sec-Fetch-Site", "same-origin"}},
			{403, []string{"Origin", own, "Sec-Fetch-Site", "same-site"}}, {403, []string{"Sec-Fetch-Site", "cross-site"}}, {403, []string{"Sec-Fetch-Site", "none"}},
			{200, []string{"Origin", own}}, {200, []string{"Sec-Fetch-Site", "same-origin"}},
		} {
			for _, y := range userRoutes {
				if y[0] != "GET" {
					i.want(x.status, y[0], y[1], `{"level":"mute"}`, append(x.h, "Cookie", good, "Content-Type", "application/json")...)
				}
			}
			level := map[int]string{403: "allow_urgent", 200: "mute"}[x.status]
			same(t, object(t, i.page("GET", "/api/preferences/sharkfin", "", good).body)["level"], any(level), fmt.Sprint("the level after ", x.h))
		}
		same(t, len(f.Subscribers()), 0, "notification streams")
	})
}

func TestTwoUsers(t *testing.T) {
	each(t, func(t *testing.T, tg target) {
		i, f, _ := web(t, tg)
		alice, bob := f.SignIn("alice"), f.SignIn("bob")
		read := func(c *websocket.Conn, kind string) any {
			t.Helper()
			_, b, err := c.ReadMessage()
			if err != nil {
				t.Fatalf("waiting for %s: %v", kind, err)
			}
			m := object(t, string(b))
			if m["type"] != kind {
				t.Fatalf("got %s, want %s", b, kind)
			}
			return m["data"]
		}
		open := func(cookie string) *websocket.Conn {
			t.Helper()
			c := i.dial("/ws/shell", cookie)
			read(c, "services_changed")
			same(t, read(c, "service_badges"), any(map[string]any{}), "badges at first")
			return c
		}
		a, a2, b := open(alice), open(alice), open(bob)
		streams := func(name string, n int) {
			t.Helper()
			i.eventually("streams of "+name, func() bool { return len(f.Streams(name)) == n })
		}
		streams("alice", 1)
		streams("bob", 1)

		f.NotifyUser("alice", `{"title":"for alice","urgency":"critical","channel":"ops","id":"7"}`)
		f.NotifyUser("alice", `{"type":"badge","count":3}`)
		var id any
		for _, c := range []*websocket.Conn{a, a2} {
			n := read(c, "notification").(map[string]any)
			same(t, n["title"], any("for alice"), "alice's")
			id = n["id"]
			same(t, read(c, "service_badge"), any(map[string]any{"service": "sharkfin", "count": 3.0}), "alice's badge")
		}
		// Nothing of it reached Bob, whose first event is his own. The same upstream
		// message is new to him.
		f.NotifyUser("bob", `{"title":"for bob","urgency":"critical","channel":"ops","id":"7"}`)
		bobs := read(b, "notification").(map[string]any)
		same(t, bobs["title"], any("for bob"), "bob's")
		open(bob) // no badge of Alice's

		bell := func(cookie string) (unread any, titles []string) {
			t.Helper()
			l := object(t, i.want(200, "GET", "/api/notifications", "", "Cookie", cookie).body)
			for _, n := range l["notifications"].([]any) {
				titles = append(titles, n.(map[string]any)["title"].(string))
			}
			return l["unread"], titles
		}
		one := func(id any) string { return fmt.Sprintf("/api/notifications/%v/read", id) }
		same(t, object(t, i.page("POST", one(id), "", bob).body), map[string]any{"read_ids": []any{}}, "bob reads alice's")
		same(t, i.page("PUT", "/api/preferences/flow", `{"level":"mute"}`, alice).status, 200, "alice mutes")
		same(t, object(t, i.page("GET", "/api/preferences/flow", "", bob).body)["level"], any("allow_urgent"), "bob's level")
		same(t, object(t, i.page("POST", one(id), "", alice).body), map[string]any{"read_ids": []any{id}}, "alice reads hers")
		same(t, read(a, "notifications_read"), any(map[string]any{"read_ids": []any{id}}), "alice's read mark")
		read(a2, "notifications_read")
		unread, titles := bell(alice)
		same(t, []any{unread, titles}, []any{0.0, []string{"for alice"}}, "alice's bell")
		unread, titles = bell(bob)
		same(t, []any{unread, titles}, []any{1.0, []string{"for bob"}}, "bob's bell")

		same(t, i.page("POST", "/forts/default/api/auth/v1/sign-out", "{}", alice).status, 200, "sign-out")
		for _, c := range []*websocket.Conn{a, a2} {
			if _, m, err := c.ReadMessage(); err == nil {
				t.Errorf("after the sign-out: %s", m)
			}
		}
		streams("alice", 0)
		for _, x := range userRoutes {
			same(t, i.page(x[0], x[1], "{}", alice).status, 401, x[1]+" after the sign-out")
		}
		same(t, i.upgrade(alice, "http://"+i.addr), 401, "/ws/shell after the sign-out")
		f.NotifyUser("bob", `{"title":"still here","id":"8"}`)
		same(t, read(b, "notification").(map[string]any)["title"], any("still here"), "bob's next")
		for _, bearer := range f.Subscribers() {
			if bearer != "sf-alice" && bearer != "sf-bob" {
				t.Errorf("a stream with the token %q", bearer)
			}
		}
	})
}

func TestMetricsAndHealth(t *testing.T) {
	each(t, func(t *testing.T, tg target) {
		i, _, _ := web(t, tg)
		same(t, object(t, i.want(200, "GET", "/v1/health", "").body)["status"], any("ok"), "health")
		resp, err := http.Get("http://" + i.metrics + "/metrics")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		var names []string
		for _, l := range strings.Split(string(b), "\n") {
			if n, ok := strings.CutPrefix(l, "# TYPE "); ok {
				names = append(names, n)
			}
		}
		slices.Sort(names)
		same(t, names, metricNames, "metrics")
		if strings.Contains(string(b), "sf-admin") {
			t.Error("a token among the metrics")
		}
	})
}

// TestSharedDatabase: each implementation goes on with the other's file, and
// with one that the store of the apps wrote a sign-in to.
func TestSharedDatabase(t *testing.T) {
	if len(targets) < 2 {
		t.Skip("needs the Rust server")
	}
	for _, order := range [][2]int{{0, 1}, {1, 0}} {
		first, second := targets[order[0]], targets[order[1]]
		t.Run(first.name+" then "+second.name, func(t *testing.T) {
			t.Parallel()
			i, f, good := web(t, first)
			i.dial("/ws/shell", good)
			i.eventually("a notification stream", func() bool { return f.Notify(`{"type":"ping"}`) > 0 })
			f.Notify(`{"title":"One","body":"b","urgency":"critical","channel":"general","id":"7","sound":"ding","sent_at":"2026-01-02T03:04:05.123Z"}`)
			f.Notify(`{"title":"Two","id":"8","sent_at":"2026-01-02T03:04:06Z"}`)
			i.eventually("both", func() bool { return object(t, i.page("GET", "/api/notifications", "", good).body)["unread"] == 2.0 })
			same(t, i.page("PUT", "/api/preferences/sharkfin", `{"level":"passive_only"}`, good).status, 200, "set the level")
			same(t, i.page("POST", "/api/notifications/2/read", "", good).status, 200, "read 2")
			bell, pref, forts := i.page("GET", "/api/notifications", "", good).body, i.page("GET", "/api/preferences/sharkfin", "", good).body, i.do("GET", "/api/forts", "").body
			i.down()

			session := domain.OIDCSession{FortName: "app", ServerURL: "https://sf.example", IssuerURL: "https://id.example", ClientID: "c", RedirectURI: "workfort://auth/callback",
				SessionToken: "s", ExpiresAt: "2099-01-01T00:00:00Z", IdentityJSON: `{"id":"u"}`, LastNotificationID: 12, PylonURL: "https://p.example", OIDCToken: "o", OIDCRefreshToken: "r"}
			db, err := store.Open(context.Background(), i.db)
			if err != nil {
				t.Fatal(err)
			}
			if err := errorsOf(db.UpsertOIDCSession(context.Background(), session), db.Close()); err != nil {
				t.Fatal(err)
			}

			i.tg = second
			i.up()
			same(t, object(t, i.page("GET", "/api/notifications", "", good).body), object(t, bell), "the bell")
			same(t, i.page("GET", "/api/preferences/sharkfin", "", good).body, pref, "preference")
			same(t, i.do("GET", "/api/forts", "").body, forts, "forts")
			same(t, i.page("POST", "/api/notifications/1/read", "", good).status, 200, "read 1")
			i.down()
			i.tg = first
			i.up()
			same(t, object(t, i.page("GET", "/api/notifications", "", good).body)["unread"], any(0.0), "unread, back at the first")
			i.down()
			if db, err = store.Open(context.Background(), i.db); err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			got, err := db.OIDCSession(context.Background(), "app")
			if err != nil || got == nil {
				t.Fatal(got, err)
			}
			same(t, *got, session, "the stored sign-in")
		})
	}
}

var metricNames = []string{
	"scope_server_build_info gauge", "scope_server_discovery_errors_total counter", "scope_server_proxy_requests_total counter",
	"scope_server_shell_ws_connections gauge", "scope_server_store_up gauge",
}
