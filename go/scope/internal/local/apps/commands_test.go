// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
	"github.com/Work-Fort/Scope/go/scope/internal/local/stack/stacktest"
)

type app struct {
	*Service
	fake      *stacktest.Engine
	locked    bool
	locks     int
	endpoints []string
	opened    []string
}

func newApp(t *testing.T) *app {
	paths := stack.NewLocalPaths(t.TempDir())
	paths.FileSecrets = true
	a := &app{fake: stacktest.New()}
	a.fake.With(func(s *stacktest.State) { s.Networks[stack.Network] = map[string]string{} })
	m := testManifest("tools-" + t.Name())
	a.Service = New(Options{
		Paths: paths,
		Engine: func(_ context.Context, endpoint string) (stack.Engine, error) {
			a.endpoints = append(a.endpoints, endpoint)
			return a.fake, nil
		},
		Manifest: func() *stack.Manifest { return m },
		Lock: func(context.Context) (func(), error) {
			if a.locked {
				t.Error("locked twice")
			}
			a.locked = true
			a.locks++
			return func() { a.locked = false }, nil
		},
		NetworkRuntime: func(context.Context, stack.Engine) (stack.NetworkRuntime, error) { return stack.NetworkRuntime{}, nil },
		Bearer:         func(context.Context) (string, error) { return "jwt-1", nil },
		GamesSupported: func(*stack.Manifest) bool { return true },
		OpenURL: func(address string) error {
			a.opened = append(a.opened, "default "+address)
			return nil
		},
	})
	a.browsers = func(context.Context) installedBrowsers {
		return installedBrowsers{browsers: []Browser{{"firefox", "Firefox"}}, defaultID: "firefox"}
	}
	a.openIn = func(_ context.Context, id, address string) error {
		a.opened = append(a.opened, id+" "+address)
		return nil
	}
	a.readyTimeout, a.readyInterval = time.Second, time.Millisecond
	return a
}

// setUp stores a complete install, whose services are at portBase.
func (a *app) setUp(t *testing.T, portBase uint16) {
	t.Helper()
	game := uint16(16189)
	cfg := &stack.LocalConfig{
		EngineEndpoint: "unix:///x", EngineFlavor: "podman", PortBase: portBase, HostAlias: "host.containers.internal",
		Initialized: true, GamePort: &game, AppGateway: true,
	}
	if err := a.o.Paths.SaveConfig(cfg); err != nil {
		t.Fatal(err)
	}
	fort := stack.NewLocalFortEntry("http://127.0.0.1:16180/")
	if err := a.o.Paths.Write(a.o.Paths.Fort(), &fort); err != nil {
		t.Fatal(err)
	}
}

func (a *app) call(t *testing.T, command, args string) string {
	t.Helper()
	v, err := a.Invoke(t.Context(), command, json.RawMessage(args))
	if err != nil {
		t.Fatalf("%s: %v", command, err)
	}
	return jsonOf(t, v)
}

func (a *app) refused(t *testing.T, command, args, part string) {
	t.Helper()
	_, err := a.Invoke(t.Context(), command, json.RawMessage(args))
	wantError(t, err, part)
}

func portOf(t *testing.T, rawURL string) uint16 {
	t.Helper()
	u := must[*url.URL](t)(url.Parse(rawURL))
	return uint16(must[uint64](t)(strconv.ParseUint(u.Port(), 10, 16)))
}

func TestAppCommands(t *testing.T) {
	probes := 0
	pylon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/catalog-sources" { // a Pylon without the list
			answer(w, 404, `404 page not found`)
			return
		}
		var body map[string]string
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || r.Method != "POST" || r.URL.Path != "/api/admin/services/probe" ||
			r.Header.Get("Authorization") != "Bearer jwt-1" ||
			body["url"] != "http://workfort-app-notes:8080" || body["health_path"] != "/ui/health" {
			t.Errorf("probe %s %s %v", r.Method, r.URL, body)
		}
		probes++
		answer(w, 200, []string{`{"connected": false}`, `{"connected": true, "status_code": 503}`, `{"connected": true, "status_code": 200}`}[probes-1])
	}))
	defer pylon.Close()
	a := newApp(t)
	spec := jsonOf(t, testSpec(t, false))
	install := `{"spec": ` + spec + `, "inputs": {"env": {"SMTP_PASSWORD": "pa55word!"}}}`

	if got := a.call(t, "local_app_list", ``); got != "[]" || len(a.endpoints) != 0 {
		t.Errorf("before the setup: %s, engines %v", got, a.endpoints)
	}
	a.refused(t, "local_app_install", install, "Local WorkFort is not initialized")
	a.refused(t, "local_app_oidc_context", `{}`, "Local WorkFort is not initialized")

	a.setUp(t, portOf(t, pylon.URL))
	want := `{"issuer":"http://127.0.0.1:16180","audience":"workfort-local","jwksUrl":"http://pylon:18000/.well-known/jwks.json"}`
	if got := a.call(t, "local_app_oidc_context", `{}`); got != want {
		t.Error(got)
	}
	if got := a.call(t, "local_app_install", install); got != `{"url":"http://workfort-app-notes:8080"}` || probes != 3 {
		t.Errorf("%s after %d probes", got, probes)
	}
	const status = `{"name":"notes","label":"Notes","version":"1.2.0","image":"ghcr.io/acme/notes:1.2.0",` +
		`"url":"http://workfort-app-notes:8080","container":"workfort-app-notes","state":"%s","detail":""}`
	running, stopped := fmt.Sprintf(status, "running"), fmt.Sprintf(status, "stopped")
	for _, c := range [][2]string{
		{"local_app_list", "[" + running + "]"}, {"local_app_stop", stopped}, {"local_app_status", stopped},
		{"local_app_start", running}, {"local_app_logs", `""`},
	} {
		if got := a.call(t, c[0], `{"name": "notes"}`); got != c[1] {
			t.Errorf("%s: %s", c[0], got)
		}
	}
	// Whether the data goes is never guessed.
	a.refused(t, "local_app_uninstall", `{"name": "notes"}`, "delete the app's data")
	if got := a.call(t, "local_app_uninstall", `{"name": "notes", "removeData": false}`); got != "null" {
		t.Error(got)
	}
	a.refused(t, "local_app_status", `{"name": "notes"}`, "not installed")
	// install, stop, start and two uninstalls.
	if a.locks != 5 || a.locked {
		t.Errorf("%d locks, held %t", a.locks, a.locked)
	}
	a.refused(t, "local_app_install", `{"spec": {"name": "pa55word!", "container": 5}}`, "arguments of the command are not valid")
	a.refused(t, "local_app_install", `{"spec": `+spec+`}`, "missing")
	a.refused(t, "local_app_explode", `{}`, "unknown command")
}

func TestARefusedProbeEndsTheInstall(t *testing.T) {
	pylon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/catalog-sources" {
			answer(w, 404, `404 page not found`)
			return
		}
		answer(w, 403, `{}`)
	}))
	defer pylon.Close()
	a := newApp(t)
	a.setUp(t, portOf(t, pylon.URL))
	a.refused(t, "local_app_install", `{"spec": `+jsonOf(t, testSpec(t, false))+`, "inputs": {}}`, "sign in to Local WorkFort as an operator")
}

// TestInstallsOnlyFromApprovedSources: the installer asks Pylon itself, so a page
// that still shows a removed source can't install from it.
func TestInstallsOnlyFromApprovedSources(t *testing.T) {
	catalog := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { answer(w, 200, `{"apps":[]}`) }))
	defer catalog.Close()
	status, sources := 200, `{"catalog_sources":[{"id":"src_1","name":"Company","url":"`+catalog.URL+`/catalog.json"}]}`
	probes := 0
	pylon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer jwt-1" {
			t.Errorf("%s without the user's token", r.URL)
		}
		if r.Method+" "+r.URL.Path == "GET /api/catalog-sources" {
			answer(w, status, sources)
			return
		}
		probes++
		answer(w, 200, `{"connected": true, "status_code": 200}`)
	}))
	defer pylon.Close()
	a := newApp(t)
	a.setUp(t, portOf(t, pylon.URL))
	install := func(source string) string {
		return `{"spec": ` + jsonOf(t, testSpec(t, false)) + `, "inputs": {"env": {"SMTP_PASSWORD": "pa55word!"}}, "source": "` + source + `"}`
	}
	const refusal = "not in the Fort's list of app sources"
	a.refused(t, "local_app_install", install("src_2"), refusal)
	a.refused(t, "local_app_install", install(""), refusal)
	approved := sources
	sources = `{}` // an empty list approves nothing
	a.refused(t, "local_app_install", install("src_1"), refusal)
	status = 503
	a.refused(t, "local_app_install", install("src_1"), "did not give its app sources")
	if got := a.call(t, "local_app_list", `{}`); got != "[]" || probes != 0 {
		t.Errorf("installed %s after %d probes", got, probes)
	}
	status, sources = 200, approved
	a.call(t, "local_app_install", install("src_1"))
	if probes == 0 {
		t.Error("not installed from an approved source")
	}
}

func TestGames(t *testing.T) {
	const ok = "http://k7q2m9.localhost:16189/.well-known/workfort/app-launch/?a=%20#ticket"
	a := newApp(t)
	if got := a.call(t, "local_games", `{}`); got != `{"ready":false,"port":null,"listen_port":17000,"browsers":[],"default_browser":null}` {
		t.Error(got)
	}
	a.refused(t, "local_open_game", `{"url": "`+ok+`"}`, "isn't set up for games")
	a.setUp(t, 16180)
	if got := a.call(t, "local_games", `{}`); got != `{"ready":true,"port":16189,"listen_port":17000,"browsers":[{"id":"firefox","name":"Firefox"}],"default_browser":"firefox"}` {
		t.Error(got)
	}
	a.call(t, "local_open_game", `{"url": "`+ok+`", "browser": "firefox"}`)
	a.call(t, "local_open_game", `{"url": "`+ok+`", "browser": null}`)
	if !slices.Equal(a.opened, []string{"firefox " + ok, "default " + ok}) {
		t.Errorf("%v", a.opened)
	}
	a.refused(t, "local_open_game", `{"url": "http://evil.example/"}`, "this isn't the address of a game")
	a.o.OpenURL = func(address string) error { return errors.New("cannot open " + address) }
	_, err := a.Invoke(t.Context(), "local_open_game", json.RawMessage(`{"url": "`+ok+`"}`))
	if err == nil || strings.Contains(err.Error(), "ticket") {
		t.Errorf("%v", err)
	}
	a.o.GamesSupported = func(*stack.Manifest) bool { return false }
	a.refused(t, "local_open_game", `{"url": "`+ok+`"}`, "isn't set up for games")
}

func TestOpensOnlyAddressesOfGames(t *testing.T) {
	for _, bad := range []string{
		"https://k7q2m9.localhost:16189/", "http://k7q2m9.localhost:16180/", "http://k7q2m9.localhost/",
		"http://localhost:16189/", "http://a.b.localhost:16189/", "http://.localhost:16189/", "http://127.0.0.1:16189/",
		"http://[::1]:16189/", "http://a.localhost.evil.com:16189/", "http://a.localhost:16189@evil.com/",
		"http://me@a.localhost:16189/", "file:///etc/passwd", "--help", "",
		// What browsers read in another way than Go does.
		`http://evil.com\.localhost:16189/`, `http://a.localhost:16189\@evil.com/`, "http://a%2Eb.localhost:16189/",
		"http://a.localhost:16189/ --flag", "http://a.localhost:16189/\n", "http://é.localhost:16189/", " http://a.localhost:16189/",
	} {
		if isGameURL(bad, 16189) {
			t.Errorf("%q was accepted", bad)
		}
	}
}

func TestToolCommands(t *testing.T) {
	a := newApp(t)
	a.fake.With(func(s *stacktest.State) {
		s.Files[stacktest.FileKey{Container: UpdaterContainer, Path: "/opt/workfort/tools/" + ResultFile}] = []byte(`{"finished_at": "b", "tools": []}`)
	})
	got := a.call(t, "local_download_tools", `{"kind": "claude", "engineEndpoint": " unix:///y "}`)
	if !strings.HasPrefix(got, `{"exit_code":0,"outcome":{"ok":true,`) {
		t.Error(got)
	}
	spec := a.fake.Created(UpdaterContainer)
	if v := envOf(t, &spec, "TOOLS_ENABLED"); v != "claude,claude-agent-acp" || !slices.Equal(a.endpoints, []string{"unix:///y"}) {
		t.Errorf("tools %s, engines %q", v, a.endpoints)
	}
	a.refused(t, "local_download_tools", `{"kind": "other"}`, "unknown provider kind other")
	a.refused(t, "local_download_tools", `{"tools": ["sh"]}`, "unknown tool sh")
	if got := a.call(t, "local_tools_status", `{}`); got != `{"running":false,"last":null}` {
		t.Error(got)
	}
}

func TestOnboardingCommand(t *testing.T) {
	h := newHive(t)
	a := newApp(t)
	a.refused(t, "local_bootstrap_onboarding_agent", `{"profile": null}`, "not initialized")
	// Hive is two ports above the base.
	a.setUp(t, portOf(t, h.URL)-2)
	if got := a.call(t, "local_bootstrap_onboarding_agent", `{"profile": null}`); got != `{"agent_id":"local-worker-onboarding","created":true,"status":"waking"}` {
		t.Error(got)
	}
	if a.locked || a.locks != 2 {
		t.Errorf("%d locks, held %t", a.locks, a.locked)
	}
}

func TestScanFindsModelServers(t *testing.T) {
	serve := func(path, body string) uint16 {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != path {
				w.WriteHeader(404)
			}
			answer(w, 200, body)
		}))
		t.Cleanup(srv.Close)
		return portOf(t, srv.URL)
	}
	l := must[net.Listener](t)(net.Listen("tcp", "127.0.0.1:0"))
	closed := uint16(l.Addr().(*net.TCPAddr).Port)
	l.Close()
	ollama := serve("/api/tags", `{"models": [{"name": "llama3.2:3b"}, {"model": "qwen3:8b"}, {"name": 5}]}`)
	vllm := serve("/v1/models", `{"object": "list", "data": [{"id": "Qwen/Qwen3-8B"}]}`)
	a := newApp(t)
	a.targets = []scanTarget{
		{serverOllama, ollama, "/api/tags"},
		// Something else answers here: not a model server.
		{serverLlamaCpp, serve("/v1/models", "hello"), "/v1/models"},
		{serverLlamaCpp, serve("/v1/models", `{"data": null}`), "/v1/models"},
		{serverVllm, vllm, "/v1/models"},
		{serverLlamaCpp, closed, "/v1/models"},
	}
	want := func(alias string) string {
		return fmt.Sprintf(`[{"kind":"ollama","port":%d,"models":["llama3.2:3b","qwen3:8b"],"base_url":"http://%s:%[1]d","openai_base_url":"http://%[2]s:%[1]d/v1"},`+
			`{"kind":"vllm","port":%[3]d,"models":["Qwen/Qwen3-8B"],"base_url":"http://%[2]s:%[3]d","openai_base_url":"http://%[2]s:%[3]d/v1"}]`, ollama, alias, vllm)
	}
	if got := a.call(t, "local_scan_llm_servers", ``); got != want("host.docker.internal") {
		t.Errorf("got  %s\nwant %s", got, want("host.docker.internal"))
	}
	a.setUp(t, 16180)
	if got := a.call(t, "local_scan_llm_servers", `{"hostAlias": " "}`); got != want("host.containers.internal") {
		t.Error(got)
	}
	if len(a.endpoints) != 0 {
		t.Error("the scan needs no engine")
	}
}

func TestEveryCommandIsKnown(t *testing.T) {
	a := newApp(t)
	a.setUp(t, 1)
	a.targets = nil
	for _, c := range Commands {
		if _, err := a.Invoke(t.Context(), c, json.RawMessage(`{}`)); err != nil && strings.Contains(err.Error(), "unknown command") {
			t.Errorf("%s: %v", c, err)
		}
	}
}

// TestPausedCatalogInstall: the installer asks the app's source right before it
// installs, whatever the page showed, and what is installed keeps running.
func TestPausedCatalogInstall(t *testing.T) {
	const paused, free = `{"status":"failed","severity_counts":{"critical":1},"installs_paused":true}`, `{"status":"passed","severity_counts":{}}`
	const waived = `{"status":"failed","severity_counts":{"critical":1},"waived":true,"waiver_disclosure":"Never called."}`
	entry := func(scan string) string { return `{"id":"acme-notes","name":"notes","security_scan":` + scan + `}` }
	status, listed, current := 200, free, ""
	source := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			t.Errorf("%s got the user's token", r.URL)
		}
		switch {
		case r.URL.Path == "/catalog.json":
			// An entry that can't be read is no reason to refuse another one.
			answer(w, status, `{"apps":[{"name":5},"?",`+entry(listed)+`]}`)
		case r.URL.Path == "/api/v1/apps/acme-notes" && current != "":
			answer(w, 200, `{"app":{"app":`+entry(current)+`}}`)
		default:
			answer(w, 404, `{}`)
		}
	}))
	defer source.Close()
	pylon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/catalog-sources" {
			answer(w, 200, `{"catalog_sources":[{"id":"src_1","name":"Company","url":"`+source.URL+`/catalog.json"}]}`)
			return
		}
		answer(w, 200, `{"connected": true, "status_code": 200}`)
	}))
	defer pylon.Close()
	a := newApp(t)
	a.setUp(t, portOf(t, pylon.URL))
	install := `{"spec": ` + jsonOf(t, testSpec(t, false)) + `, "inputs": {"env": {"SMTP_PASSWORD": "pa55word!"}}, "source": "src_1"}`

	status = 503
	a.refused(t, "local_app_install", install, "did not say whether it can be installed (503)")
	status, listed = 200, paused
	a.refused(t, "local_app_install", install, "Adding is paused.")
	// A cached catalog that is older than what the source knows.
	listed, current = free, paused
	a.refused(t, "local_app_install", install, "Adding is paused.")
	if got := a.call(t, "local_app_list", `{}`); got != "[]" {
		t.Errorf("installed %s", got)
	}
	// Fixed, without an address for one app, and with an exception of an admin.
	for _, scans := range [][2]string{{free, free}, {free, ""}, {waived, waived}} {
		listed, current = scans[0], scans[1]
		a.call(t, "local_app_install", install)
	}
	listed, current = paused, paused
	a.refused(t, "local_app_install", install, "Adding is paused.")
	if got := a.call(t, "local_app_list", `{}`); !strings.Contains(got, `"state":"running"`) {
		t.Errorf("after the pause: %s", got)
	}
}
