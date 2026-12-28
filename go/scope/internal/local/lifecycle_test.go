// SPDX-License-Identifier: Apache-2.0

package local

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
	"github.com/Work-Fort/Scope/go/scope/internal/local/stack/stacktest"
)

const (
	clientSecret   = "c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LXNlY3I"
	authKeeperKey  = "hvk_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	loginKeeperKey = "hvk_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
)

// fakeLoopback is a computer where only taken is in use.
type fakeLoopback struct {
	taken  []uint16
	noIPv6 bool
}

func (f *fakeLoopback) hasIPv6() bool           { return !f.noIPv6 }
func (f *fakeLoopback) isFree(port uint16) bool { return !slices.Contains(f.taken, port) }

type harness struct {
	t      *testing.T
	engine *stacktest.Engine
	o      *orchestrator
	net    *fakeLoopback
	mu     sync.Mutex
	events []Progress

	tools      []Tool
	toolsOK    bool
	downloads  [][]string
	restarts   []string
	restartMsg string
}

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func equal[T any](t *testing.T, got, want T) {
	t.Helper()
	if g, w := fmt.Sprintf("%+v", got), fmt.Sprintf("%+v", want); g != w {
		t.Fatalf("got  %s\nwant %s", g, w)
	}
}

func fails(t *testing.T, err error, parts ...string) {
	t.Helper()
	if err == nil {
		t.Fatalf("no error, want one with %q", parts)
	}
	for _, p := range parts {
		if !strings.Contains(err.Error(), p) {
			t.Fatalf("%q is not in: %v", p, err)
		}
	}
}

func keeperSeed(keeper, key string) []byte {
	return fmt.Appendf(nil, `{"schema":%q,"service":%q,"generated_at":"2026-12-14T00:00:00Z","identities":[],
		"peers":{"hive":{"base_url":"http://hive:17000","key":%q}}}`, seedSchema, keeper, key)
}

func scopeSeed() []byte {
	return fmt.Appendf(nil, `{"schema":%q,"service":"scope","oidc":{"issuer":"http://127.0.0.1:16180",
		"client_id":"workfort-app","client_secret":%q}}`, seedSchema, clientSecret)
}

func seedFile(consumer string) stacktest.FileKey {
	return stacktest.FileKey{Container: localInitContainer, Path: "/seed/" + consumer + "/seed.json"}
}

func newHarness(t *testing.T) *harness {
	h := &harness{t: t, engine: stacktest.New(), net: &fakeLoopback{}, toolsOK: true}
	h.engine.With(func(s *stacktest.State) {
		s.Files[seedFile("scope")] = scopeSeed()
		s.Files[seedFile("auth-keeper")] = keeperSeed("auth-keeper", authKeeperKey)
		s.Files[seedFile("login-keeper")] = keeperSeed("login-keeper", loginKeeperKey)
	})
	paths := stack.LocalPaths{Dir: filepath.Join(t.TempDir(), "local"), FileSecrets: true}
	h.o = &orchestrator{
		engine: h.engine, manifest: stack.Embedded().Clone(), paths: paths, secrets: paths.Secrets(),
		healthy: always, loopback: h.net, platform: stack.Linux,
		progress: func(p Progress) {
			h.mu.Lock()
			defer h.mu.Unlock()
			h.events = append(h.events, p)
		},
		healthTimeout: 20 * time.Millisecond, healthInterval: time.Millisecond,
	}
	return h
}

func always(context.Context, string) bool { return true }
func never(context.Context, string) bool  { return false }

func testConfig() stack.LocalConfig {
	return stack.LocalConfig{
		EngineEndpoint: "unix:///var/run/docker.sock", EngineFlavor: "docker", PortBase: 16180, HostAlias: "host.docker.internal",
	}
}

func (h *harness) tryInit() error {
	_, err := h.o.init(h.t.Context(), testConfig(), localUser{name: "kaz", displayName: "Kaz W"})
	return err
}

func (h *harness) init() *harness {
	h.t.Helper()
	check(h.t, h.tryInit())
	return h
}

func (h *harness) tryStart() error {
	_, err := h.o.start(h.t.Context())
	return err
}

func (h *harness) start() {
	h.t.Helper()
	check(h.t, h.tryStart())
}

// callsOf are the engine calls that run makes.
func (h *harness) callsOf(run func()) []string {
	n := len(h.engine.Calls())
	run()
	return h.engine.Calls()[n:]
}

func (h *harness) state(f func(s *stacktest.State)) { h.engine.With(f) }

func (h *harness) running(container string) (yes bool) {
	h.state(func(s *stacktest.State) { c := s.Containers[container]; yes = c != nil && c.Running })
	return
}

func (h *harness) spec(container string) (spec stack.ContainerSpec) {
	h.t.Helper()
	h.state(func(s *stacktest.State) {
		if c := s.Containers[container]; c != nil {
			spec = c.Spec.Clone()
		}
	})
	if spec.Name == "" {
		h.t.Fatalf("no container %s", container)
	}
	return
}

func (h *harness) names(which func(s *stacktest.State) []string) (out []string) {
	h.state(func(s *stacktest.State) { out = which(s) })
	slices.Sort(out)
	return
}

func containers(s *stacktest.State) []string { return slices.Collect(maps.Keys(s.Containers)) }
func volumes(s *stacktest.State) []string    { return slices.Collect(maps.Keys(s.Volumes)) }

func (h *harness) config() stack.LocalConfig {
	h.t.Helper()
	cfg, err := h.o.paths.LoadConfig()
	check(h.t, err)
	if cfg == nil {
		h.t.Fatal("no config")
	}
	return *cfg
}

func (h *harness) errorsSeen() (out []string) {
	for _, e := range h.events {
		if e.Status == "error" {
			out = append(out, e.Message)
		}
	}
	return
}

func (h *harness) secret(key string) string {
	v, _, err := h.o.secrets.Get(key)
	check(h.t, err)
	return v
}

func contains(t *testing.T, list []string, want ...string) {
	t.Helper()
	for _, w := range want {
		if !slices.Contains(list, w) {
			t.Fatalf("no %q in %q", w, list)
		}
	}
}

// inOrderOf fails unless the calls are all there and in this order (the last of each).
func inOrderOf(t *testing.T, calls []string, want ...string) {
	t.Helper()
	at := -1
	for _, w := range want {
		i := len(calls) - 1
		for i >= 0 && calls[i] != w {
			i--
		}
		if i <= at {
			t.Fatalf("%q is missing or too early in %q", w, calls)
		}
		at = i
	}
}

func noneWith(t *testing.T, list []string, prefixes ...string) {
	t.Helper()
	for _, l := range list {
		for _, p := range prefixes {
			if strings.HasPrefix(l, p) {
				t.Fatalf("%q in %q", l, list)
			}
		}
	}
}

func flags(cmd []string, flag string) (out []string) {
	for i := 0; i+1 < len(cmd); i++ {
		if cmd[i] == flag {
			out = append(out, cmd[i+1])
		}
	}
	return
}

func envOf(s stack.ContainerSpec, name string) string {
	v, ok := s.EnvValue(name)
	if !ok {
		return "(none)"
	}
	return v
}

func manifestWith(pylon, combine string) *stack.Manifest {
	m := stack.Embedded().Clone()
	m.SetComponentImage("pylon", stack.ImageRef{Image: "ghcr.io/work-fort/pylon:" + pylon})
	m.SetComponentImage("combine", stack.ImageRef{Image: "ghcr.io/work-fort/combine:" + combine})
	return m
}

func (h *harness) setImage(id, image string) {
	m := h.o.manifest.Clone()
	m.SetComponentImage(id, stack.ImageRef{Image: image})
	h.o.manifest = m
}

func TestLocalInitCommand(t *testing.T) {
	spec := localInitSpec(stack.Embedded(), hostPorts{16180}, localUser{"kaz", "Kaz W"})
	equal(t, spec.Image, "ghcr.io/work-fort/pylon:v0.40.0")
	equal(t, spec.User, "0:0")
	want := strings.Fields(`local-init --db /data/pylon.db --seed-out /seed/ --issuer http://127.0.0.1:16180
		--jwks-url http://pylon:18000/.well-known/jwks.json --user-name kaz --user-display-name Kaz_W
		--services sharkfin,hive,flow,combine --app-gateway --auth-keeper --login-keeper
		--owner pylon=10001:10001 --owner scope=0:0 --owner auth-keeper=0:0 --owner login-keeper=0:0
		--owner sharkfin=0:0 --owner hive=0:0 --owner flow=0:0 --owner combine=0:0
		--service-url sharkfin=http://127.0.0.1:16181 --service-url hive=http://127.0.0.1:16182
		--service-url flow=http://127.0.0.1:16183 --service-url combine=http://127.0.0.1:16184
		--probe-url sharkfin=http://sharkfin:16000 --probe-url hive=http://hive:17000
		--probe-url flow=http://flow:17200 --probe-url combine=http://combine:23232
		--peer-url sharkfin=http://sharkfin:16000/api --peer-url hive=http://hive:17000
		--peer-url flow=http://flow:17200 --peer-url combine=http://combine:23232/api
		--worker-scopes sharkfin=agent-build`)
	want[slices.Index(want, "Kaz_W")] = "Kaz W"
	equal(t, spec.Cmd[:len(want)], want)
	contains(t, flags(spec.Cmd, "--worker-scopes"), "combine=repo:read,repo:write,pr:read,pr:write,issue:read,issue:write")
	equal(t, len(spec.Mounts), 1+len(stack.SeedConsumers)+len(stack.Keepers))
	equal(t, spec.Labels[stack.LabelLocal], "1")
	noneWith(t, localInitSpec(stack.Embedded(), hostPorts{16180}, localUser{"kaz", "  "}).Cmd, "--user-display-name")
}

func TestServiceWiring(t *testing.T) {
	m, ports := stack.Embedded(), hostPorts{16200}
	opts := serviceOptions{withSeed: true, engineSocket: "/var/run/docker.sock", maxWorkers: ptr(uint32(2))}
	specs := map[string]stack.ContainerSpec{}
	for _, name := range stack.Services {
		s := *serviceSpec(m, name, ports, opts)
		specs[name] = s
		equal(t, s.Name, "workfort-"+name)
		equal(t, s.Network, stack.NetworkAttach{Name: "workfort-local", Aliases: []string{name}})
		equal(t, s.RestartPolicy, "unless-stopped")
		for _, p := range s.Ports {
			equal(t, p.HostIP, "127.0.0.1")
		}
		seeded := slices.Contains(s.Mounts, stack.VolumeMount("workfort-seed-"+name, "/seed", true))
		equal(t, seeded, name != "pylon")
	}
	equal(t, specs["pylon"].Cmd, strings.Fields("daemon --local-auth --db /data/pylon.db --bind 0.0.0.0"))
	equal(t, specs["pylon"].Ports, []stack.PortPublish{{ContainerPort: 18000, HostIP: "127.0.0.1", HostPort: 16200}})
	for name, want := range map[string]string{
		"sharkfin": "[{SHARKFIN_LOCAL_MODE true} {SHARKFIN_DAEMON 0.0.0.0:16000} {XDG_STATE_HOME /data} {SHARKFIN_MEDIA_MAX_UPLOAD 500MiB}]",
		"hive":     "[{HIVE_LOCAL_MODE true} {HIVE_BIND 0.0.0.0} {HIVE_DB /data/hive.db}]",
		"flow": "[{FLOW_WORKER_RUNTIME local} {FLOW_BIND 0.0.0.0} {XDG_STATE_HOME /data} " +
			"{FLOW_LOCAL_WORKER_IMAGE ghcr.io/work-fort/adjutant:v0.117.2} {FLOW_LOCAL_NATIVE_WORKER_IMAGE ghcr.io/work-fort/adjutant:v0.117.2} " +
			"{FLOW_LOCAL_NETWORK workfort-local} {FLOW_LOCAL_TOOLS_VOLUME workfort-tools} {FLOW_LOCAL_TOOLS_MOUNT /opt/workfort/tools} " +
			"{FLOW_LOCAL_FLOW_URL http://flow:17200} {FLOW_LOCAL_ENGINE_SOCKET /run/workfort/engine.sock} {FLOW_LOCAL_MAX_WORKERS 2}]",
		"combine": "[{COMBINE_HTTP_PUBLIC_URL http://127.0.0.1:16204} {COMBINE_HTTP_INTERNAL_URLS http://combine:23232}]",
	} {
		equal(t, fmt.Sprint(specs[name].Env), want)
	}
	if !slices.Contains(specs["flow"].Mounts, stack.BindMount("/var/run/docker.sock", flowEngineSocket, false)) {
		t.Fatal("Flow has no engine socket")
	}
	if !slices.Contains(specs["combine"].Mounts, stack.VolumeMount("workfort-combine-data", "/combine-data", false)) {
		t.Fatal("Combine has no data volume")
	}
	// Labels don't count for the fingerprint; every setting does.
	opts.maxWorkers = ptr(uint32(3))
	flow := specs["flow"]
	if flow.Labels[stack.LabelSpec] == serviceSpec(m, "flow", ports, opts).Labels[stack.LabelSpec] {
		t.Fatal("a changed setting is not seen")
	}
}

func TestSeeds(t *testing.T) {
	const issuer = "http://127.0.0.1:16180"
	got, err := parseScopeSeed(scopeSeed(), issuer+"/")
	check(t, err)
	equal(t, got, clientSecret)
	for _, bad := range []struct{ old, new, issuer string }{
		{"", "", "http://127.0.0.1:16200"},
		{seedSchema, "workfort.local-seed/v2", issuer},
		{`"scope"`, `"flow"`, issuer},
		{clientSecret, " ", issuer},
		{`{`, `!`, issuer},
	} {
		_, err := parseScopeSeed([]byte(strings.Replace(string(scopeSeed()), bad.old, bad.new, 1)), bad.issuer)
		fails(t, err)
		if strings.Contains(err.Error(), clientSecret) {
			t.Fatal("an error shows the secret")
		}
	}
	ok := keeperSeed("auth-keeper", authKeeperKey)
	key, err := parseKeeperSeed(ok, "auth-keeper")
	check(t, err)
	equal(t, key, authKeeperKey)
	_, err = parseKeeperSeed(ok, "login-keeper")
	fails(t, err, "seed is for auth-keeper, not login-keeper")
	for _, peers := range []string{`{}`, `{"hive":{}}`, `{"hive":{"key":""}}`, `{"hive":{"key":"  "}}`, `{"hive":{"key":null}}`} {
		_, err := parseKeeperSeed(fmt.Appendf(nil, `{"schema":%q,"service":"auth-keeper","peers":%s}`, seedSchema, peers), "auth-keeper")
		fails(t, err, "peers.hive.key")
	}
	_, err = parseKeeperSeed([]byte("not json"), "auth-keeper")
	fails(t, err)
}

func TestInit(t *testing.T) {
	h := newHarness(t)
	fort, err := h.o.init(t.Context(), testConfig(), localUser{name: "kaz"})
	check(t, err)
	equal(t, *fort, stack.NewLocalFortEntry("http://127.0.0.1:16180"))
	equal(t, h.secret(stack.OIDCClientSecretKey("local")), clientSecret)
	equal(t, h.secret(stack.KeeperKeyName("auth-keeper")), authKeeperKey)
	equal(t, h.secret(stack.KeeperKeyName("login-keeper")), loginKeeperKey)

	// The init container and every seed volume are gone; the data volumes stay.
	equal(t, h.names(containers), []string{"workfort-combine", "workfort-flow", "workfort-hive", "workfort-pylon", "workfort-sharkfin"})
	equal(t, h.names(volumes), []string{"workfort-combine-data", "workfort-flow-data", "workfort-hive-data",
		"workfort-pylon-data", "workfort-sharkfin-data", "workfort-tools"})
	seededAtFirst := map[string]bool{}
	h.state(func(s *stacktest.State) {
		equal(t, s.Networks["workfort-local"][stack.LabelLocal], "1")
		for _, c := range s.Created {
			for _, m := range c.Mounts {
				seededAtFirst[c.Name] = seededAtFirst[c.Name] || m.Target == "/seed"
			}
		}
	})
	for _, name := range stack.Services {
		equal(t, h.running(containerName(name)), true)
		for _, m := range h.spec(containerName(name)).Mounts {
			if m.Target == "/seed" {
				t.Fatalf("%s still has its seed", name)
			}
		}
		equal(t, seededAtFirst[containerName(name)], name != "pylon")
	}
	cfg := h.config()
	if !cfg.Initialized || cfg.InitializedAt == nil || cfg.PortBase != 16180 {
		t.Fatalf("%+v", cfg)
	}
	equal(t, h.events[len(h.events)-1].Step, "done")
	shown, _ := json.Marshal(h.events)
	for _, secret := range []string{clientSecret, authKeeperKey, loginKeeperKey} {
		if strings.Contains(string(shown), secret) {
			t.Fatal("an event shows a secret")
		}
	}
	fails(t, h.tryInit(), "already initialized")
}

func TestInitFailuresAndRetry(t *testing.T) {
	t.Run("a seed volume stays", func(t *testing.T) {
		h := newHarness(t)
		h.state(func(s *stacktest.State) { s.StickyVolumes["workfort-seed-flow"] = true })
		fails(t, h.tryInit(), "workfort-seed-flow")
		equal(t, h.config().Initialized, false)
		h.state(func(s *stacktest.State) { clear(s.StickyVolumes) })
		h.init()
	})
	t.Run("local-init fails", func(t *testing.T) {
		h := newHarness(t)
		h.state(func(s *stacktest.State) {
			s.ExitCodes[localInitContainer] = 1
			s.Logs[localInitContainer] = []string{"--issuer must be http"}
		})
		fails(t, h.tryInit(), "exited with 1", "--issuer must be http")
	})
	t.Run("a service is not healthy", func(t *testing.T) {
		h := newHarness(t)
		h.o.healthy = never
		fails(t, h.tryInit(), "pylon did not become healthy")
		equal(t, h.events[len(h.events)-1].Step, "health")
	})
	t.Run("a keeper has no key", func(t *testing.T) {
		for _, seed := range [][]byte{nil, keeperSeed("login-keeper", "")} {
			h := newHarness(t)
			h.state(func(s *stacktest.State) {
				delete(s.Files, seedFile("login-keeper"))
				if seed != nil {
					s.Files[seedFile("login-keeper")] = seed
				}
			})
			err := h.tryInit()
			fails(t, err, "login-keeper")
			// Nothing half stored, and the init container is gone.
			equal(t, h.secret(stack.KeeperKeyName("auth-keeper"))+h.secret(stack.OIDCClientSecretKey("local")), "")
			equal(t, h.config().Initialized, false)
			equal(t, h.names(containers), nil)
			h.state(func(s *stacktest.State) {
				s.Files[seedFile("login-keeper")] = keeperSeed("login-keeper", loginKeeperKey)
			})
			h.init()
		}
	})
}

func TestStopStartStatusLogs(t *testing.T) {
	h := newHarness(t).init()
	worker := stack.NewContainerSpec("workfort-adjutant-wi_1", "acp")
	worker.Labels = stack.Labels(workerLabel, "wi_1")
	check(t, h.engine.CreateContainer(t.Context(), &worker))
	check(t, h.engine.StartContainer(t.Context(), worker.Name))

	calls := h.callsOf(func() { check(t, h.o.stop(t.Context())) })
	equal(t, calls, []string{"stop workfort-adjutant-wi_1", "stop workfort-combine", "stop workfort-flow",
		"stop workfort-hive", "stop workfort-sharkfin", "stop workfort-pylon"})
	st, err := h.o.status(t.Context())
	check(t, err)
	for _, s := range st.Services {
		equal(t, s.State, "exited")
		equal(t, s.Healthy, false)
	}
	equal(t, len(st.Others), 1)

	st, err = h.o.start(t.Context())
	check(t, err)
	equal(t, *st.PylonURL, "http://127.0.0.1:16180")
	for _, s := range st.Services {
		equal(t, s.State, "running")
		equal(t, s.Healthy, true)
	}
	h.state(func(s *stacktest.State) { s.Logs["workfort-hive"] = []string{"a", "b", "c"} })
	logs, err := h.o.logs(t.Context(), "hive", 2)
	check(t, err)
	equal(t, logs, "b\nc")
	_, err = h.o.logs(t.Context(), "workfort-adjutant-wi_1", 5)
	check(t, err)
	_, err = h.o.logs(t.Context(), "someone-elses-container", 5)
	fails(t, err, "is not a Local WorkFort container")
}

func TestStartRecreatesChangedImages(t *testing.T) {
	h := newHarness(t)
	fails(t, h.tryStart(), "not initialized")
	h.init()
	h.setImage("hive", "ghcr.io/work-fort/hive:v0.38.0")
	calls := h.callsOf(h.start)
	inOrderOf(t, calls, "pull ghcr.io/work-fort/hive:v0.38.0", "remove workfort-hive", "create workfort-hive", "start workfort-hive")
	noneWith(t, calls, "remove workfort-pylon", "remove_volume")
	equal(t, h.spec("workfort-hive").Image, "ghcr.io/work-fort/hive:v0.38.0")
}

func TestReset(t *testing.T) {
	h := newHarness(t).init()
	theirs := stack.NewContainerSpec("postgres", "postgres")
	check(t, h.engine.CreateContainer(t.Context(), &theirs))
	check(t, h.engine.CreateVolume(t.Context(), "pgdata", nil))
	check(t, h.o.paths.WizardSet(json.RawMessage(`{"step":3}`)))

	forgot := 0
	forget := func() error { forgot++; return nil }
	fails(t, h.o.reset(t.Context(), false, forget), "confirm to continue")
	equal(t, h.config().Initialized, true)
	check(t, h.o.reset(t.Context(), true, forget))
	equal(t, forgot, 1)
	equal(t, h.names(containers), []string{"postgres"})
	equal(t, h.names(volumes), []string{"pgdata"})
	h.state(func(s *stacktest.State) { equal(t, len(s.Networks), 0) })
	cfg, err := h.o.paths.LoadConfig()
	check(t, err)
	wizard, err := h.o.paths.WizardGet()
	check(t, err)
	if cfg != nil || wizard != nil {
		t.Fatal("the state is still there")
	}
	for _, k := range []string{stack.OIDCClientSecretKey("local"), stack.KeeperKeyName("auth-keeper"), stack.KeeperKeyName("login-keeper")} {
		equal(t, h.secret(k), "")
	}
	h.init()
}

// ── games ──

func (h *harness) readyForGames() bool {
	cfg := h.config()
	return cfg.Initialized && cfg.AppGateway && GamesSupported(h.o.manifest) && deref(cfg.GamePort) == 16189
}

// updatedToGames is an install from before games, then the app update that brings them.
func updatedToGames(t *testing.T) *harness {
	h := newHarness(t)
	h.o.manifest = manifestWith("v0.21.0", "v0.33.1")
	h.init()
	h.o.manifest = manifestWith("v0.39.0", "v0.54.0")
	return h
}

// gamesSetUp fails unless the calls gave Combine the key once and left nothing behind.
func (h *harness) gamesSetUp(calls []string) {
	t := h.t
	t.Helper()
	equal(t, h.readyForGames(), true)
	// Both are down while the key is made.
	inOrderOf(t, calls, "start workfort-pylon-init", "create workfort-pylon", "create workfort-combine")
	first := func(c string) int { return slices.Index(calls, c) }
	if s := first("start workfort-pylon-init"); first("stop workfort-pylon") > s || first("stop workfort-combine") > s || s < 0 {
		t.Fatalf("%q", calls)
	}
	init := h.engine.Created(localInitContainer)
	contains(t, init.Cmd, "--app-gateway")
	equal(t, init.Mounts, []stack.Mount{
		stack.VolumeMount("workfort-pylon-data", "/data", false), stack.VolumeMount("workfort-seed-combine", "/seed/combine", false),
	})
	h.noSeedLeft()
}

func (h *harness) noSeedLeft() {
	h.t.Helper()
	for _, name := range stack.Services {
		for _, m := range h.spec(containerName(name)).Mounts {
			if m.Target == "/seed" {
				h.t.Fatalf("%s still has a seed", name)
			}
		}
	}
	vs := h.names(volumes)
	noneWith(h.t, vs, "workfort-seed-")
	for _, name := range stack.Services {
		contains(h.t, vs, dataVolume(name))
	}
	noneWith(h.t, h.names(containers), localInitContainer)
}

func TestGamePort(t *testing.T) {
	for _, c := range []struct {
		pylon, combine string
		want           bool
	}{
		{"v0.39.0", "v0.54.0", true}, {"v0.40.1", "v1.0.0", true}, {"v0.38.0", "v0.54.0", false},
		{"v0.39.0", "v0.53.0", false}, {"latest", "v0.54.0", false}, {"v0.39.0-rc.1", "v0.54.0", false},
	} {
		equal(t, GamesSupported(manifestWith(c.pylon, c.combine)), c.want)
	}
	equal(t, GamesSupported(stack.Embedded()), true)

	m, net := manifestWith("v0.39.0", "v0.54.0"), &fakeLoopback{}
	choose := func(base, want uint16) {
		t.Helper()
		port, err := chooseGamePort(m, base, net)
		check(t, err)
		equal(t, port, want)
	}
	choose(16180, 16189)
	choose(16190, 16198) // 16199 is the sign-in callback.
	net.taken = []uint16{16189, 16188}
	choose(16180, 16187)
	// Never a service's port, even if it looks free.
	net.taken = []uint16{16189, 16188, 16187, 16186}
	_, err := chooseGamePort(m, 16180, net)
	fails(t, err, "16180–16189")

	pylon := serviceSpec(m, "pylon", hostPorts{16180}, serviceOptions{games: &gamePort{16189, true}})
	equal(t, pylon.Ports, []stack.PortPublish{
		{ContainerPort: 18000, HostIP: "127.0.0.1", HostPort: 16180},
		{ContainerPort: 17000, HostIP: "127.0.0.1", HostPort: 16189},
		{ContainerPort: 17000, HostIP: "::1", HostPort: 16189},
	})
	equal(t, flags(pylon.Cmd, "--local-app-port"), []string{"17000"})
	equal(t, flags(pylon.Cmd, "--local-app-public-port"), []string{"16189"})
	equal(t, len(serviceSpec(m, "pylon", hostPorts{16180}, serviceOptions{games: &gamePort{16189, false}}).Ports), 2)
}

func TestSystemLoopbackSeesATakenPort(t *testing.T) {
	for _, ip := range []string{"127.0.0.1:0", "[::1]:0"} {
		l, err := net.Listen("tcp", ip)
		if err != nil {
			continue // no ::1 here
		}
		if (systemLoopback{}).isFree(uint16(l.Addr().(*net.TCPAddr).Port)) {
			t.Errorf("%s is taken", l.Addr())
		}
		l.Close()
	}
}

func TestGamesInANewInstall(t *testing.T) {
	h := newHarness(t).init()
	equal(t, h.readyForGames(), true)
	contains(t, h.engine.Created(localInitContainer).Cmd, "--app-gateway")
	noneWith(t, h.callsOf(h.start), "create ", "stop ")

	h = newHarness(t)
	h.o.manifest = manifestWith("v0.38.0", "v0.72.1")
	h.init()
	noneWith(t, h.engine.Created(localInitContainer).Cmd, "--app-gateway")
	noneWith(t, h.spec("workfort-pylon").Cmd, "--local-app-port")
	equal(t, h.config().GamePort, nil)
}

func TestStartPreparesAnInstallForGamesOnce(t *testing.T) {
	h := updatedToGames(t)
	h.gamesSetUp(h.callsOf(h.start))
	noneWith(t, h.callsOf(h.start), "create ", "stop ")
}

func TestInterruptedGamesSetupIsRepairedByStarting(t *testing.T) {
	h := updatedToGames(t)
	h.state(func(s *stacktest.State) { s.ExitCodes[localInitContainer] = 1 })
	fails(t, h.tryStart(), "local-init exited with 1")
	// It may have upgraded the database, so the old Pylon stays off.
	equal(t, h.running("workfort-pylon"), false)
	equal(t, h.readyForGames(), false)
	h.state(func(s *stacktest.State) { clear(s.ExitCodes) })
	h.start()
	equal(t, h.readyForGames(), true)
	h.noSeedLeft()

	// Interrupted after Combine started with the seed.
	h = updatedToGames(t)
	h.o.healthy = never
	fails(t, h.tryStart())
	equal(t, h.readyForGames(), false)
	check(t, h.o.stop(t.Context()))
	if err := h.engine.RemoveVolume(t.Context(), "workfort-seed-combine"); !stack.IsConflict(err) {
		t.Fatal(err)
	}
	h.o.healthy = always
	h.gamesSetUp(h.callsOf(h.start))
}

func TestWhatRanBeforeRunsAgainWhenLocalInitNeverStarted(t *testing.T) {
	h := updatedToGames(t)
	h.state(func(s *stacktest.State) { s.StartFailures[localInitContainer] = "no init" })
	err := h.tryStart()
	fails(t, err)
	equal(t, err.Error(), "no init")
	for name, version := range map[string]string{"workfort-pylon": "v0.21.0", "workfort-combine": "v0.33.1"} {
		equal(t, h.running(name), true)
		equal(t, stack.ImageVersion(h.spec(name).Image), version)
	}
	h.state(func(s *stacktest.State) { s.StartFailures["workfort-pylon"] = "no pylon" })
	fails(t, h.tryStart(), "no init", "pylon could not be started again: no pylon")
	h.state(func(s *stacktest.State) { clear(s.StartFailures) })
	h.start()
	equal(t, h.readyForGames(), true)
}

func TestATakenGamePort(t *testing.T) {
	// In use by our own Pylon: nothing to report.
	h := updatedToGames(t)
	h.start()
	h.net.taken = []uint16{16189}
	h.start()
	// By another program: named, and never replaced, as game addresses contain it.
	check(t, h.o.stop(t.Context()))
	fails(t, h.tryStart(), "Port 16189", "games")
	h.net.taken = nil
	h.start()
	equal(t, h.readyForGames(), true)
}

// ── rehearsal: the update from old pins, with the app gone at the worst moments ──

func (h *harness) updated() {
	h.t.Helper()
	cfg := h.config()
	if !cfg.AppGateway || cfg.GamePort == nil {
		h.t.Fatalf("%+v", cfg)
	}
	for _, name := range stack.Services {
		equal(h.t, h.spec(containerName(name)).Image, svc(h.o.manifest, name).Reference())
		equal(h.t, h.running(containerName(name)), true)
	}
	h.noSeedLeft()
	equal(h.t, h.pending(), nil)
	noneWith(h.t, h.engine.Calls()[h.sinceInit():], "remove_volume workfort-pylon-data", "remove_volume workfort-combine-data",
		"remove_volume workfort-flow-data", "remove_volume workfort-hive-data", "remove_volume workfort-sharkfin-data", "remove_volume workfort-tools")
}

func (h *harness) sinceInit() int {
	return slices.Index(h.engine.Calls(), "create_volume workfort-tools")
}

func rehearse(t *testing.T, old map[string]string) *harness {
	h := newHarness(t)
	target := h.o.manifest
	for name, version := range old {
		h.setImage(name, "ghcr.io/work-fort/"+name+":"+version)
	}
	h.init()
	h.o.manifest = target
	return h
}

var beforeGames = map[string]string{"pylon": "v0.21.0", "flow": "v0.98.2", "combine": "v0.33.1"}

func TestRehearsalUpdateKeepsTheData(t *testing.T) {
	h := rehearse(t, beforeGames)
	out := h.apply(false)
	equal(t, out.Status, "updated")
	equal(t, out.Warnings, []string{})
	h.updated()
}

func TestRehearsalAppGoneDuringLocalInit(t *testing.T) {
	h := rehearse(t, beforeGames)
	for range 2 {
		cfg, err := h.o.reserveGamePort(t.Context(), h.config())
		check(t, err)
		check(t, h.o.startGatewayInit(t.Context(), hostPorts{cfg.PortBase}))
		equal(t, h.config().AppGateway, false)
	}
	h.apply(false)
	h.updated()
}

func TestRehearsalAppGoneWhileCombineHasTheSeed(t *testing.T) {
	h := rehearse(t, beforeGames)
	for range 2 {
		ctx, gone := context.WithCancel(t.Context())
		h.o.healthTimeout = time.Minute
		h.o.healthy = func(_ context.Context, url string) bool {
			if strings.HasPrefix(url, "http://127.0.0.1:16184") {
				gone()
				return false
			}
			return true
		}
		_, err := h.o.start(ctx)
		fails(t, err, "canceled")
		seeded, err := h.engine.ListContainers(t.Context(), stack.LabelSeed, "1")
		check(t, err)
		equal(t, len(seeded), 1)
		equal(t, seeded[0].Name, "workfort-combine")
		contains(t, h.names(volumes), "workfort-seed-combine")
		equal(t, h.config().AppGateway, false)
	}
	h.o.healthy = always
	check(t, h.o.stop(t.Context()))
	h.start()
	h.updated()
}

func TestRehearsalATakenGamePortStopsTheUpdateAndNothingElse(t *testing.T) {
	h := rehearse(t, beforeGames)
	cfg := h.config()
	cfg.GamePort = ptr(uint16(16189))
	check(t, h.o.paths.SaveConfig(&cfg))
	h.net.taken = []uint16{16189}
	calls := h.callsOf(func() {
		for _, err := range []error{h.tryStart(), h.tryApply(false)} {
			fails(t, err)
			equal(t, err.Error(), gamePortTaken(16189).Error())
		}
	})
	noneWith(t, calls, "stop ", "remove ")
	h.net.taken = nil
	h.apply(false)
	h.updated()
}

func TestRehearsalFromTheLastVersions(t *testing.T) {
	h := rehearse(t, map[string]string{"flow": "v0.98.2", "combine": "v0.69.3"})
	port := *h.config().GamePort
	h.apply(false)
	h.updated()
	equal(t, *h.config().GamePort, port)
}
