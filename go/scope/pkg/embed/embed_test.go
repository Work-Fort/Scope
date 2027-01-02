// SPDX-License-Identifier: Apache-2.0

package embed

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/store"
	"github.com/Work-Fort/Scope/go/scope/internal/store/storetest"
	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
	"github.com/Work-Fort/Scope/go/scope/internal/webdist"
)

// What the program that runs the modules expects of each.
var _ interface {
	Name() string
	Prefix() string
	Handler() http.Handler
	Close(context.Context) error
} = (*Module)(nil)

func shell(title string) fstest.MapFS {
	return fstest.MapFS{"index.html": {Data: []byte("<title>" + title + "</title>")}, "app.js": {Data: []byte("export default 1")}}
}

func config(f *testfort.Fort, name string) Config {
	return Config{Database: ":memory:", Web: shell(name), Fort: Fort{Name: name, PylonURL: f.URL, PassportURL: f.URL + "/passport/", Local: true}}
}

func start(t *testing.T, ctx context.Context, cfg Config) *Module {
	t.Helper()
	m, err := Start(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { m.Close(context.Background()) })
	return m
}

func get(h http.Handler, path, cookie string) *httptest.ResponseRecorder {
	r := httptest.NewRequest("GET", path, nil)
	if cookie != "" {
		r.Header.Set("Cookie", cookie)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func eventually(t *testing.T, what string, f func() bool) {
	t.Helper()
	for end := time.Now().Add(20 * time.Second); !f(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("%s: not within 20 s", what)
		}
	}
}

func closeIn(t *testing.T, m *Module) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := m.Close(ctx); err != nil {
		t.Errorf("close: %v", err)
	}
}

// running are the stacks of goroutines in this module's code or in net/http's client,
// but not those of the test and of the fort that it asks.
func running() (out []string) {
	b := make([]byte, 4<<20)
	for _, g := range strings.Split(string(b[:runtime.Stack(b, true)]), "\n\n") {
		ours := strings.Contains(g, "Scope/go/scope/") || strings.Contains(g, "net/http.(*persistConn)") || strings.Contains(g, "database/sql")
		if ours && !strings.Contains(g, "testing.tRunner") && !strings.Contains(g, "internal/testfort") {
			out = append(out, g)
		}
	}
	return out
}

func noneRunning(t *testing.T) {
	t.Helper()
	var left []string
	for end := time.Now().Add(5 * time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if left = running(); len(left) == 0 {
			return
		}
	}
	t.Errorf("%d goroutines left:\n%s", len(left), strings.Join(left, "\n\n"))
}

func TestStartServesAndClosesCleanly(t *testing.T) {
	noneRunning(t) // control: the tests before this one left nothing
	f := testfort.New(t)
	logger, mux := slog.Default(), http.DefaultServeMux
	names := []string{"one", "two"}
	modules := make([]*Module, len(names))
	var wg sync.WaitGroup
	for i, name := range names {
		wg.Go(func() {
			var err error
			if modules[i], err = Start(context.Background(), config(f, name)); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if t.Failed() {
		t.FailNow()
	}
	admin := f.SignIn("admin")
	for i, m := range modules {
		name := names[i]
		if m.Name() != "scope" || m.Prefix() != "/" {
			t.Errorf("name %q, prefix %q", m.Name(), m.Prefix())
		}
		if w := get(m.Handler(), "/", ""); w.Code != 200 || w.Body.String() != "<title>"+name+"</title>" {
			t.Errorf("%s: shell: %d %q", name, w.Code, w.Body)
		}
		var forts []struct{ Name, Pylon string }
		if w := get(m.Handler(), "/api/forts", ""); json.Unmarshal(w.Body.Bytes(), &forts) != nil || len(forts) != 1 || forts[0].Name != name || forts[0].Pylon != f.URL {
			t.Errorf("%s: forts: %d %s", name, w.Code, w.Body)
		}
		eventually(t, name+": the services", func() bool {
			return strings.Contains(get(m.Handler(), "/api/services", admin).Body.String(), `"name":"sharkfin"`)
		})
		if w := get(m.Handler(), "/forts/"+name+"/api/sharkfin/api/v1/messages", admin); w.Code != 200 {
			t.Errorf("%s: proxied: %d %s", name, w.Code, w.Body)
		}
		// Sessions are checked: nobody gets a user's data without one.
		if w := get(m.Handler(), "/api/notifications", ""); w.Code != http.StatusUnauthorized {
			t.Errorf("%s: notifications without a session: %d", name, w.Code)
		}
		if w := get(m.Handler(), "/metrics", ""); strings.Contains(w.Body.String(), "scope_server_") {
			t.Errorf("%s: the public handler has the metrics", name)
		}
		if w := get(m.MetricsHandler(), "/metrics", ""); w.Code != 200 || !strings.Contains(w.Body.String(), "scope_server_store_up 1\n") ||
			!strings.Contains(w.Body.String(), `scope_server_proxy_requests_total{status_class="2xx"} 1`+"\n") {
			t.Errorf("%s: metrics: %d %s", name, w.Code, w.Body)
		}
	}

	closeIn(t, modules[0])
	closeIn(t, modules[0])
	if w := get(modules[0].Handler(), "/v1/health", ""); w.Code != http.StatusServiceUnavailable {
		t.Errorf("a closed module answers %d", w.Code)
	}
	if w := get(modules[1].Handler(), "/v1/health", ""); w.Code != 200 {
		t.Errorf("the other module doesn't go on: %d %s", w.Code, w.Body)
	}
	closeIn(t, modules[1])
	noneRunning(t)
	if slog.Default() != logger || http.DefaultServeMux != mux {
		t.Error("the program's defaults changed")
	}
	if _, pattern := mux.Handler(httptest.NewRequest("GET", "/metrics", nil)); pattern != "" {
		t.Errorf("registered on the default mux: %q", pattern)
	}
}

// TestCloseEndsConnections: an open shell and a proxied WebSocket, which no http.Server
// closes, end with the module, and the stream's cursor is stored before that.
func TestCloseEndsConnections(t *testing.T) {
	f := testfort.New(t)
	cfg := config(f, "one")
	cfg.Database = filepath.Join(t.TempDir(), "scope.db")
	m := start(t, context.Background(), cfg)
	web := httptest.NewServer(m.Handler())
	defer web.Close()
	admin := f.SignIn("admin")
	eventually(t, "the services", func() bool {
		return get(m.Handler(), "/forts/one/api/sharkfin/api/v1/messages", admin).Code == 200
	})
	dial := func(path string) *websocket.Conn {
		t.Helper()
		c, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(web.URL, "http")+path, http.Header{"Cookie": {admin}, "Origin": {web.URL}})
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		t.Cleanup(func() { c.Close() })
		return c
	}
	conns := []*websocket.Conn{dial("/ws/shell"), dial("/forts/one/ws/sharkfin/api/v1/notifications/subscribe")}
	eventually(t, "both streams", func() bool { return len(f.Subscribers()) == 2 })
	f.Notify(`{"id":"41","title":"Hello","body":"x","urgency":"active"}`)
	eventually(t, "the notification", func() bool {
		return strings.Contains(get(m.Handler(), "/api/notifications", admin).Body.String(), "Hello")
	})

	closeIn(t, m)
	for i, c := range conns {
		c.SetReadDeadline(time.Now().Add(5 * time.Second))
		for {
			_, _, err := c.ReadMessage()
			if err == nil {
				continue
			}
			var timeout interface{ Timeout() bool }
			if errors.As(err, &timeout) && timeout.Timeout() {
				t.Errorf("connection %d is still open", i)
			}
			break
		}
	}

	m = start(t, context.Background(), cfg)
	eventually(t, "the services after a restart", func() bool {
		return get(m.Handler(), "/forts/one/api/sharkfin/api/v1/messages", admin).Code == 200
	})
	again := httptest.NewServer(m.Handler())
	defer again.Close()
	web = again
	dial("/ws/shell")
	eventually(t, "the stream from its cursor", func() bool {
		since := f.Streams("admin")
		return len(since) > 0 && since[len(since)-1] == "41"
	})
}

func TestWrongFortDenied(t *testing.T) {
	f := testfort.New(t)
	cfg := config(f, "one")
	cfg.Database = filepath.Join(t.TempDir(), "scope.db")
	// Another fort that the database still has is no more this module's than an unknown one.
	db, err := store.Open(context.Background(), cfg.Database)
	if err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(db.UpsertFort(context.Background(), domain.Fort{Name: "earlier", Pylon: &f.URL}), db.Close()); err != nil {
		t.Fatal(err)
	}
	m := start(t, context.Background(), cfg)
	admin := f.SignIn("admin")
	eventually(t, "the services", func() bool {
		return strings.Contains(get(m.Handler(), "/forts/one/api/services", admin).Body.String(), "sharkfin")
	})
	if body := get(m.Handler(), "/api/forts", "").Body.String(); strings.Contains(body, "earlier") || !strings.Contains(body, "one") {
		t.Errorf("forts: %s", body)
	}
	f.Take()
	for _, fort := range []string{"other-fort", "earlier", "One", "one%2F", "%zz"} {
		for _, path := range []string{"services", "session", "theme", "sharkfin/api/v1/messages", "auth/v1/token"} {
			r := httptest.NewRequest("GET", "/", nil)
			r.URL.Path, r.URL.RawPath = "/forts/"+strings.ReplaceAll(fort, "%2F", "/")+"/api/"+path, "/forts/"+fort+"/api/"+path
			r.Header.Set("Cookie", admin)
			w := httptest.NewRecorder()
			m.Handler().ServeHTTP(w, r)
			if w.Code != http.StatusNotFound || strings.Contains(w.Body.String(), "sharkfin") {
				t.Errorf("%s: %d %s", r.URL.RawPath, w.Code, w.Body)
			}
		}
	}
	if seen := f.Take(); len(seen) != 0 {
		t.Errorf("requests reached the configured fort: %+v", seen)
	}
}

func TestEmbedCancelAndRestart(t *testing.T) {
	f := testfort.New(t)
	cfg := config(f, "one")
	cfg.Database = filepath.Join(t.TempDir(), "sub", "scope.db")
	admin := f.SignIn("admin")
	put := func(m *Module, level string) int {
		r := httptest.NewRequest("PUT", "/api/preferences/sharkfin", strings.NewReader(`{"level":"`+level+`"}`))
		r.Header.Set("Cookie", admin)
		r.Header.Set("Origin", "http://"+r.Host)
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		m.Handler().ServeHTTP(w, r)
		return w.Code
	}

	ctx, cancel := context.WithCancel(context.Background())
	m := start(t, ctx, cfg)
	if code := put(m, "mute"); code != 200 {
		t.Fatalf("preference: %d", code)
	}
	cancel()
	select {
	case <-m.ran:
	case <-time.After(10 * time.Second):
		t.Fatal("the background work goes on after ctx")
	}
	if w := get(m.Handler(), "/v1/health", ""); w.Code != 200 {
		t.Errorf("between ctx and Close: %d", w.Code)
	}
	closeIn(t, m)
	noneRunning(t)

	m = start(t, context.Background(), cfg)
	if w := get(m.Handler(), "/api/preferences/sharkfin", admin); w.Code != 200 || !strings.Contains(w.Body.String(), `"level":"mute"`) {
		t.Errorf("after the restart: %d %s", w.Code, w.Body)
	}
	if w := get(m.Handler(), "/", ""); w.Code != 200 {
		t.Errorf("shell after the restart: %d", w.Code)
	}
}

// TestCloseInTime: a request that doesn't end can't hold Close up, and the database is
// closed all the same.
func TestCloseInTime(t *testing.T) {
	m := start(t, context.Background(), config(testfort.New(t), "one"))
	body, more := io.Pipe()
	reading := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		r := httptest.NewRequest("POST", "/forts/one/api/auth/v1/update-user", io.MultiReader(signal{reading}, body))
		m.Handler().ServeHTTP(httptest.NewRecorder(), r)
	}()
	<-reading
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	if err := m.Close(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("close: %v", err)
	}
	if err := m.db.Ping(context.Background()); err == nil {
		t.Error("the database is still open")
	}
	more.Close()
	<-done
	closeIn(t, m)
}

// signal is an empty reader that tells when it is read.
type signal struct{ read chan struct{} }

func (s signal) Read([]byte) (int, error) { close(s.read); return 0, io.EOF }

func TestConfig(t *testing.T) {
	good := Config{Database: ":memory:", Web: shell("x")}
	with := func(change func(*Config)) Config { c := good; change(&c); return c }
	for name, c := range map[string]Config{
		"Database":         with(func(c *Config) { c.Database = "" }),
		"Fort.PylonURL":    with(func(c *Config) { c.Fort.PylonURL = "user:secret@pylon" }),
		"Fort.PassportURL": with(func(c *Config) { c.Fort.PassportURL = "ftp://secret" }),
		"Fort.Services":    with(func(c *Config) { c.Fort.Services = []string{""} }),
		"PublicOrigin":     with(func(c *Config) { c.PublicOrigin = "secret.example.com" }),
	} {
		m, err := Start(context.Background(), c)
		if err == nil {
			m.Close(context.Background())
		}
		if err == nil || !strings.Contains(err.Error(), name) || strings.Contains(err.Error(), "secret") {
			t.Errorf("%s: %v", name, err)
		}
	}
	m, err := Start(context.Background(), with(func(c *Config) { c.Web = nil }))
	if err == nil {
		m.Close(context.Background())
	}
	if built := webdist.FS() != nil; built != (err == nil) {
		t.Errorf("without Web, shell built in %v: %v", built, err)
	}
	ended, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := Start(ended, good); !errors.Is(err, context.Canceled) {
		t.Errorf("with a ctx that ended: %v", err)
	}
	noneRunning(t)
	if body := get(start(t, context.Background(), good).Handler(), "/api/forts", "").Body.String(); !strings.Contains(body, `"name":"default"`) {
		t.Errorf("the fort's default name: %s", body)
	}
}

// TestLogger: what the module's parts log goes to its own logger.
func TestLogger(t *testing.T) {
	var mu sync.Mutex
	var log bytes.Buffer
	cfg := config(testfort.New(t), "one")
	cfg.Fort.PylonURL = "http://127.0.0.1:1"
	cfg.Logger = slog.New(slog.NewTextHandler(writer(func(p []byte) (int, error) {
		mu.Lock()
		defer mu.Unlock()
		return log.Write(p)
	}), nil))
	start(t, context.Background(), cfg)
	eventually(t, "the log", func() bool {
		mu.Lock()
		defer mu.Unlock()
		return strings.Contains(log.String(), "pylon services") && strings.Contains(log.String(), "fort=one")
	})
}

type writer func([]byte) (int, error)

func (f writer) Write(p []byte) (int, error) { return f(p) }

// TestStandalone: scope-server lists every fort that it stores and serves the first one.
func TestStandalone(t *testing.T) {
	f := testfort.New(t)
	forts := []domain.Fort{{Name: "a", Local: true, Pylon: &f.URL}, {Name: "b", Pylon: &f.URL}}
	m := start(t, context.Background(), Config{Database: ":memory:", Web: shell("x"),
		Standalone: &Standalone{Forts: forts, PassportURLs: map[string]string{"a": f.URL + "/passport"}}})
	if body := get(m.Handler(), "/api/forts", "").Body.String(); !strings.Contains(body, `"name":"a"`) || !strings.Contains(body, `"name":"b"`) {
		t.Errorf("forts: %s", body)
	}
	if w := get(m.Handler(), "/forts/other/api/services", ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"services":[]`) {
		t.Errorf("another fort: %d %s", w.Code, w.Body)
	}
	if w := get(m.Handler(), "/api/session", f.SignIn("admin")); !strings.Contains(w.Body.String(), "true") {
		t.Errorf("session: %s", w.Body)
	}
	if _, err := Start(context.Background(), Config{Database: ":memory:", Web: shell("x"), Standalone: &Standalone{}}); err == nil || err.Error() != "no forts configured" {
		t.Errorf("without forts: %v", err)
	}
}

// readOnlyHost gives the process a home, a folder for temporary files and a working
// directory that nothing can be written to. Call it after what the test itself writes.
func readOnlyHost(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(dir, 0o700) })
	for _, name := range []string{"TMPDIR", "TEMP", "TMP", "SQLITE_TMPDIR", "HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"} {
		t.Setenv(name, dir)
	}
	t.Chdir(dir) // for relative paths
	// Root may write anyway; then only what is left behind shows.
	if f, err := os.CreateTemp("", "control"); err == nil {
		f.Close()
		os.Remove(f.Name())
		if os.Getuid() > 0 {
			t.Fatal("the folder can be written to")
		}
	}
	return dir
}

func nothingIn(t *testing.T, dir string) {
	t.Helper()
	if err := filepath.WalkDir(dir, func(path string, _ fs.DirEntry, err error) error {
		if err == nil && path != dir {
			t.Errorf("written to the host's disk: %s", path)
		}
		return err
	}); err != nil {
		t.Error(err)
	}
}

// TestCloudModeZeroHostDisk: in WorkFort Cloud the module keeps nothing on the host's
// disk, not even for a moment. internal/boundaries checks the same in the source.
func TestCloudModeZeroHostDisk(t *testing.T) {
	t.Run("memory", func(t *testing.T) { zeroHostDisk(t, ":memory:") })
	t.Run("postgres", func(t *testing.T) { zeroHostDisk(t, storetest.Postgres(t)) })
	// The control: a database that is a file does need the disk.
	t.Run("file", func(t *testing.T) {
		if os.Getuid() <= 0 {
			t.Skip("needs a user that a read-only folder stops")
		}
		cfg := config(testfort.New(t), "one")
		dir := readOnlyHost(t)
		cfg.Database = filepath.Join(dir, "sub", "scope.db")
		m, err := Start(context.Background(), cfg)
		if err == nil {
			m.Close(context.Background())
		}
		if !errors.Is(err, fs.ErrPermission) {
			t.Errorf("a database file in a read-only folder: %v", err)
		}
		nothingIn(t, dir)
	})
}

func zeroHostDisk(t *testing.T, database string) {
	const origin = "http://example.com" // httptest's
	f := testfort.New(t)
	cfg := config(f, "one")
	cfg.Database = database
	var mu sync.Mutex
	var log bytes.Buffer
	cfg.Logger = slog.New(slog.NewTextHandler(writer(func(p []byte) (int, error) {
		mu.Lock()
		defer mu.Unlock()
		return log.Write(p)
	}), &slog.HandlerOptions{Level: slog.LevelWarn}))
	defer func() { // a write that failed may show only here
		mu.Lock()
		defer mu.Unlock()
		if log.Len() > 0 {
			t.Errorf("logged:\n%s", &log)
		}
	}()
	dir := readOnlyHost(t)
	m := start(t, context.Background(), cfg)

	cookies := map[string]string{}
	do := func(method, path, kind string, body io.Reader, want int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest(method, path, body)
		for name, value := range cookies {
			r.AddCookie(&http.Cookie{Name: name, Value: value})
		}
		if body != nil {
			r.Header.Set("Origin", origin)
			r.Header.Set("Content-Type", kind)
		}
		w := httptest.NewRecorder()
		m.Handler().ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body)
		}
		for _, c := range w.Result().Cookies() {
			if c.MaxAge < 0 {
				delete(cookies, c.Name)
			} else {
				cookies[c.Name] = c.Value
			}
		}
		return w
	}

	if body := do("GET", "/", "", nil, 200).Body.String(); body != "<title>one</title>" {
		t.Errorf("shell: %s", body)
	}
	if body := do("GET", "/api/forts", "", nil, 200).Body.String(); !strings.Contains(body, `"name":"one"`) {
		t.Errorf("forts: %s", body)
	}

	// Sign in with OpenID Connect, through the provider's page.
	var page struct {
		URL string `json:"auth_url"`
	}
	w := do("POST", "/forts/one/api/sign-in/start", "application/json", strings.NewReader(`{"return_to":"/forts/one/chat"}`), 200)
	if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	client := http.Client{Transport: &http.Transport{DisableKeepAlives: true}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Get(page.URL)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	callback, err := url.Parse(resp.Header.Get("Location"))
	if err != nil || callback.Path != "/auth/callback" {
		t.Fatalf("the provider sent the browser to %q (%v)", callback, err)
	}
	if to := do("GET", callback.RequestURI(), "", nil, 303).Header().Get("Location"); to != "/forts/one/chat" {
		t.Fatalf("not signed in: sent to %s", to)
	}
	if body := do("GET", "/forts/one/api/session", "", nil, 200).Body.String(); !strings.Contains(body, `"authenticated":true`) {
		t.Errorf("session: %s", body)
	}

	eventually(t, "the services", func() bool {
		return strings.Contains(do("GET", "/forts/one/api/services", "", nil, 200).Body.String(), `"name":"sharkfin"`)
	})
	do("GET", "/forts/one/api/sharkfin/api/v1/messages", "", nil, 200)
	f.Notices.Publish(testfort.Notice{ID: "a", Issuer: "ops", Revision: "1", Title: "Update tonight", Expires: time.Now().Add(time.Hour)})
	eventually(t, "the maintenance notice", func() bool {
		return strings.Contains(do("GET", "/forts/one/api/services", "", nil, 200).Body.String(), "Update tonight")
	})
	do("POST", "/forts/one/api/maintenance-notices/a/dismiss", "application/json", strings.NewReader(`{"issuer":"ops","revision":"1"}`), 204)
	if body := do("GET", "/forts/one/api/services", "", nil, 200).Body.String(); strings.Contains(body, "Update tonight") {
		t.Errorf("services after the dismissal: %s", body)
	}
	do("PUT", "/api/preferences/sharkfin", "application/json", strings.NewReader(`{"level":"mute"}`), 200)
	if body := do("GET", "/api/preferences/sharkfin", "", nil, 200).Body.String(); !strings.Contains(body, `"level":"mute"`) {
		t.Errorf("preference: %s", body)
	}
	// An upload larger than what net/http keeps of a form in memory.
	var form bytes.Buffer
	parts := multipart.NewWriter(&form)
	part, err := parts.CreateFormFile("file", "large.bin")
	if err != nil {
		t.Fatal(err)
	}
	part.Write(make([]byte, 48<<20))
	parts.Close()
	size := strconv.Itoa(form.Len())
	if body := do("POST", "/forts/one/api/sharkfin/api/v1/files", parts.FormDataContentType(), &form, 201).Body.String(); !strings.Contains(body, " "+size+" ") {
		t.Errorf("upload of %s bytes: %s", size, body)
	}
	if w := get(m.MetricsHandler(), "/metrics", ""); w.Code != 200 || !strings.Contains(w.Body.String(), "scope_server_store_up 1\n") {
		t.Errorf("metrics: %d %s", w.Code, w.Body)
	}

	nothingIn(t, dir)
	closeIn(t, m)
	nothingIn(t, dir)
}
