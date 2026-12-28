// SPDX-License-Identifier: Apache-2.0

package stack_test

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
	"github.com/Work-Fort/Scope/go/scope/internal/local/stack/stacktest"
)

const gib = 1 << 30

func ptr[T any](v T) *T { return &v }

func TestPortBlocks(t *testing.T) {
	spec := stack.Embedded().PortBlock
	all := func(uint16) bool { return true }
	for _, c := range []struct {
		name   string
		frozen *uint16
		free   func(uint16) bool
		want   uint16
		err    string
	}{
		{"default", nil, all, 16180, ""},
		// 16190–16199 contains the reserved 16199.
		{"busy", nil, func(p uint16) bool { return p != 16185 }, 16200, ""},
		{"frozen", ptr(uint16(16200)), all, 16200, ""},
		{"frozen and busy", ptr(uint16(16180)), func(p uint16) bool { return p != 16181 }, 0,
			"the Local WorkFort ports 16180–16189 are in use by another program; free them, or reset Local WorkFort to choose new ports"},
		{"none", nil, func(uint16) bool { return false }, 0, "no free block of local ports was found"},
		{"beyond the last port", ptr(uint16(65530)), all, 0, "no free block of local ports was found"},
	} {
		b, err := stack.SelectPortBlock(spec, c.frozen, c.free)
		if c.err == "" && (err != nil || b.Base != c.want || b.Size != 10) || c.err != "" && (err == nil || err.Error() != c.err) {
			t.Error(c.name, b, err)
		}
	}
}

func TestResources(t *testing.T) {
	for _, c := range []struct {
		mem, disk uint64
		hint      uint32
		warnings  int
	}{{5 * gib, 100 * gib, 1, 1}, {7 * gib, 100 * gib, 1, 0}, {8 * gib, 100 * gib, 2, 0}, {64 * gib, gib, 4, 1}} {
		r := stack.AssessResources(c.mem, &c.disk)
		if r.ConcurrencyHint != c.hint || len(r.Warnings) != c.warnings {
			t.Error(c, r)
		}
	}
	if free, err := stack.DiskFree(t.TempDir()); err != nil || free == 0 {
		t.Error(free, err)
	}
}

func TestEndpointCandidates(t *testing.T) {
	linux := stack.CandidateEndpoints(stack.Linux, stack.HostEnv{
		Vars: map[string]string{"DOCKER_HOST": "tcp://127.0.0.1:2375", "XDG_RUNTIME_DIR": "/run/user/1000"},
		Home: "/home/u", UID: 1000,
	})
	var got []string
	for _, c := range linux {
		got = append(got, c.Endpoint)
	}
	// XDG_RUNTIME_DIR and the uid give the same path, listed once.
	if want := []string{
		"tcp://127.0.0.1:2375", "unix:///var/run/docker.sock", "unix:///home/u/.docker/desktop/docker.sock",
		"unix:///run/user/1000/podman/podman.sock", "unix:///run/user/1000/docker.sock",
		"unix:///run/podman/podman.sock", "unix:///home/u/.colima/default/docker.sock",
	}; !slices.Equal(got, want) {
		t.Error(got)
	}
	var sources []string
	for _, c := range stack.CandidateEndpoints(stack.MacOS, stack.HostEnv{Home: "/Users/u", UID: 501}) {
		sources = append(sources, c.Source)
	}
	if want := []string{"Docker Desktop", "OrbStack", "Colima", "Colima", "Podman Desktop", "Podman Desktop", "Docker"}; !slices.Equal(sources, want) {
		t.Error(sources)
	}
	win := stack.CandidateEndpoints(stack.Windows, stack.HostEnv{UID: -1})
	if len(win) != 2 || win[0].Endpoint != "npipe:////./pipe/docker_engine" {
		t.Error(win)
	}
	if stack.EndpointMayExist("unix://"+t.TempDir()+"/none") || !stack.EndpointMayExist("tcp://h:1") {
		t.Error("EndpointMayExist")
	}
}

func TestHostAliasAndSocketMountFollowTheEngine(t *testing.T) {
	if stack.HostAlias("podman") != "host.containers.internal" || stack.HostAlias("docker") != "host.docker.internal" {
		t.Error("alias")
	}
	for _, c := range []struct {
		p                      stack.Platform
		flavor, endpoint, want string
	}{
		{stack.Linux, "podman", "unix:///run/user/1000/podman/podman.sock", "/run/user/1000/podman/podman.sock"},
		{stack.MacOS, "docker", "unix:///Users/u/.docker/run/docker.sock", "/var/run/docker.sock"},
		{stack.Windows, "podman", "npipe:////./pipe/podman-machine-default", "/run/podman/podman.sock"},
		{stack.Linux, "docker", "tcp://h:2375", ""},
	} {
		if got := stack.EngineSocketBindSource(c.p, c.flavor, c.endpoint); got != c.want {
			t.Error(c, got)
		}
	}
}

func TestProxyEnvIsReadWithoutCredentials(t *testing.T) {
	p := stack.ReadProxyEnv(stack.HostEnv{Vars: map[string]string{
		"https_proxy": "http://u:p%40ss@proxy.corp:3128", "NO_PROXY": "intranet.corp",
	}})
	if *p.HTTPSProxy != "http://proxy.corp:3128/" || !p.HasCredentials || *p.NoProxy != "intranet.corp" || p.HTTPProxy != nil {
		t.Error(p)
	}
	for raw, want := range map[string]string{
		"HTTP://Proxy.Corp:80":        "http://proxy.corp/",
		"https://u@proxy:8443/a?b":    "https://proxy:8443/a?b",
		"http://u:p#x@proxy.corp":     "(not a valid URL)",
		"http://u:p%zz^s@proxy:3128/": "http://proxy:3128/",
		"proxy.corp:3128":             "proxy.corp:3128",
		"10.0.0.1:3128":               "(not a valid URL)",
		"u:secret@proxy:3128":         "(not a valid URL)",
		"http://[::1]:3128":           "http://[::1]:3128/",
		"http://":                     "(not a valid URL)",
	} {
		if got, _ := stack.RedactProxy(raw); got != want {
			t.Errorf("%s: %s", raw, got)
		}
	}
}

func TestCABundlesAreCounted(t *testing.T) {
	path := filepath.Join(t.TempDir(), "corp.pem")
	if err := os.WriteFile(path, []byte(strings.Repeat("-----BEGIN CERTIFICATE-----\nA\n-----END CERTIFICATE-----\n", 2)), 0o600); err != nil {
		t.Fatal(err)
	}
	b := stack.ReadCABundles(stack.HostEnv{Vars: map[string]string{"NODE_EXTRA_CA_CERTS": path, "SSL_CERT_FILE": path}})
	if len(b) != 1 || b[0] != (stack.CABundle{Source: "NODE_EXTRA_CA_CERTS", Path: path, Certificates: 2}) {
		t.Error(b)
	}
}

func TestReport(t *testing.T) {
	in := stack.PreflightInput{PortSpec: stack.Embedded().PortBlock, Env: stack.HostEnv{UID: -1}}
	r := stack.BuildReport(t.Context(), in)
	got, _ := json.Marshal(r)
	guidance, _ := json.Marshal(stack.NoEngineGuidance)
	if want := `{"engine":null,"engine_endpoint":null,"engines_tried":[],"arch_supported":false,"resources":null,"port_block":null,` +
		`"port_error":null,"host_alias":null,"proxy":{"http_proxy":null,"https_proxy":null,"no_proxy":null,"has_credentials":false},` +
		`"ca_bundles":[],"initialized":false,"guidance":` + string(guidance) + `}`; string(got) != want {
		t.Errorf("%s", got)
	}

	e := stacktest.New()
	e.With(func(s *stacktest.State) { s.Info.Flavor, s.Info.MemTotal = "podman", 4*gib })
	in.Engine, in.Endpoint = e, "unix:///run/podman/podman.sock"
	in.IsFree = func(p uint16) bool { return p >= 16200 }
	in.DiskFree = ptr(uint64(50 * gib))
	r = stack.BuildReport(t.Context(), in)
	if !r.ArchSupported || *r.HostAlias != "host.containers.internal" || r.PortBlock.Base != 16200 ||
		r.Resources.ConcurrencyHint != 1 || len(r.Resources.Warnings) != 1 || *r.EngineEndpoint != in.Endpoint {
		t.Error(r)
	}
	// Once set up, our own containers hold the frozen ports.
	in.Initialized, in.FrozenBase = true, ptr(uint16(16180))
	if r = stack.BuildReport(t.Context(), in); r.PortBlock == nil || r.PortBlock.Base != 16180 {
		t.Error(r.PortBlock, r.PortError)
	}
}

// --- network

func corp() stack.NetworkConfig {
	return stack.NetworkConfig{
		HTTPProxy: ptr("http://proxy.corp:3128"), HTTPSProxy: ptr("http://proxy.corp:3128"),
		ProxyUsername: ptr("kaz"), ProxyPassword: ptr("p@ss:word/1"), NoProxy: ptr("intranet.corp"),
		ExtraCAPEM: ptr("-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----"),
	}
}

const withLogin = "http://kaz:p%40ss%3Aword%2F1@proxy.corp:3128"

func TestSavedCredentialsStayWhenThePageSendsNone(t *testing.T) {
	edited := stack.NetworkConfig{HTTPProxy: ptr("http://other.corp:3128")}
	edited.KeepCredentials(corp())
	if *edited.ProxyUsername != "kaz" || *edited.ProxyPassword != "p@ss:word/1" || *edited.HTTPProxy != "http://other.corp:3128" {
		t.Error("lost")
	}
	// With no proxy left there is nothing to sign in to.
	var cleared stack.NetworkConfig
	cleared.KeepCredentials(corp())
	if cleared != (stack.NetworkConfig{}) {
		t.Error("kept without a proxy")
	}
	// A typed user name or password replaces them.
	typed := stack.NetworkConfig{HTTPProxy: ptr("http://other.corp:3128"), ProxyUsername: ptr("new")}
	typed.KeepCredentials(corp())
	if *typed.ProxyUsername != "new" || typed.ProxyPassword != nil {
		t.Error("mixed")
	}
}

func TestCredentialsAreEncodedAndHidden(t *testing.T) {
	c := corp()
	if c.EffectiveHTTPSProxy() != withLogin {
		t.Error(c.EffectiveHTTPSProxy())
	}
	v := c.View()
	if !v.HasCredentials || *v.HTTPSProxy != "http://proxy.corp:3128/" || v.ExtraCACount != 1 {
		t.Error(v)
	}
	if want := "HTTP_PROXY=" + withLogin + "\nHTTPS_PROXY=" + withLogin + "\nNO_PROXY=intranet.corp\n"; c.ProxyEnvFile() != want {
		t.Error(c.ProxyEnvFile())
	}
	b, _ := json.Marshal(v)
	files := stack.RuntimeFiles(c)
	shown := string(b) + c.String() + c.LogValue().String() + files[0].String()
	if strings.Contains(shown, "kaz") || strings.Contains(shown, "ss") && strings.Contains(shown, "word") {
		t.Error(shown)
	}
	// Credentials in the URL win.
	c.HTTPProxy = ptr("http://a:b@proxy.corp:3128/")
	if got := c.EffectiveHTTPProxy(); got != "http://a:b@proxy.corp:3128/" {
		t.Error(got)
	}
}

func TestNetworkValidation(t *testing.T) {
	change := func(f func(*stack.NetworkConfig)) stack.NetworkConfig { c := corp(); f(&c); return c }
	for want, c := range map[string]stack.NetworkConfig{
		"": corp(),
		"the HTTPS proxy must be an http:// or https:// URL": change(func(c *stack.NetworkConfig) { c.HTTPSProxy = ptr("socks5://x:1") }),
		"the HTTP proxy is not a URL":                        change(func(c *stack.NetworkConfig) { c.HTTPProxy = ptr("proxy") }),
		"the extra certificates are not PEM certificates":    change(func(c *stack.NetworkConfig) { c.ExtraCAPEM = ptr("not a cert") }),
		"a proxy user name or password needs a proxy":        {ProxyPassword: ptr("x")},
	} {
		if err := c.Validate(); (err == nil) != (want == "") || err != nil && err.Error() != want {
			t.Errorf("%q: %v", want, err)
		}
	}
}

func TestSettingsRoundTripThroughTheSecretStore(t *testing.T) {
	dir := t.TempDir()
	s := stack.NewSecretStore(nil, dir)
	if c, err := stack.LoadNetworkConfig(s); err != nil || c != (stack.NetworkConfig{}) {
		t.Error(c, err)
	}
	if err := stack.SaveNetworkConfig(s, stack.NetworkConfig{HTTPProxy: ptr("http://a&b:1")}); err != nil {
		t.Fatal(err)
	}
	// As the Rust app writes it.
	if b, _ := os.ReadFile(filepath.Join(dir, "network-config")); string(b) !=
		`{"http_proxy":"http://a&b:1","https_proxy":null,"proxy_username":null,"proxy_password":null,"no_proxy":null,"extra_ca_pem":null}` {
		t.Errorf("%s", b)
	}
	if err := stack.SaveNetworkConfig(s, corp()); err != nil {
		t.Fatal(err)
	}
	if c, err := stack.LoadNetworkConfig(s); err != nil || *c.ProxyPassword != "p@ss:word/1" || *c.ExtraCAPEM != *corp().ExtraCAPEM {
		t.Error(err)
	}
}

func TestPushSendsFullSettingsWithPut(t *testing.T) {
	type seen struct {
		line, auth string
		body       map[string]string
	}
	got := make(chan seen, 4)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		s := seen{line: r.Method + " " + r.URL.Path, auth: r.Header.Get("Authorization")}
		_ = json.Unmarshal(b, &s.body)
		got <- s
		if strings.HasPrefix(r.URL.Path, "/api/") {
			http.Error(w, "bad proxy "+withLogin, 422)
		}
	}))
	defer srv.Close()
	res := stack.PushNetworkConfig(t.Context(), srv.Client(), corp(), stack.PushTargets(srv.URL+"/", srv.URL), "jwt-1")
	if len(res) != 2 || !res[0].OK || res[1] != (stack.PushResult{Service: "combine", Error: "combine answered 422"}) {
		t.Error(res)
	}
	for _, line := range []string{"PUT /v1/agent-network", "PUT /api/v1/network"} {
		s := <-got
		if s.line != line || s.auth != "Bearer jwt-1" || s.body["https_proxy"] != withLogin || s.body["no_proxy"] != "intranet.corp" ||
			!strings.Contains(s.body["ca_bundle"], "BEGIN CERTIFICATE") {
			t.Error(s)
		}
	}
	srv.Close()
	for _, r := range stack.PushNetworkConfig(t.Context(), http.DefaultClient, corp(), stack.PushTargets(srv.URL, srv.URL), "jwt") {
		if r.OK || strings.Contains(r.Error, "p%40ss") || strings.Contains(r.Error, "/network") {
			t.Error(r)
		}
	}
}

func TestRuntimeFilesGoIntoAFreshVolume(t *testing.T) {
	e := stacktest.New()
	rt, err := stack.WriteRuntime(t.Context(), e, "tools-updater", corp())
	if err != nil || rt.Volume != stack.NetworkVolume || !slices.Equal(rt.Env, []stack.EnvVar{
		{Name: "ADJUTANT_PROXY_FILE", Value: "/run/workfort/network/proxy.env"},
		{Name: "ADJUTANT_EXTRA_CA_FILE", Value: "/run/workfort/network/extra-ca.pem"},
	}) {
		t.Fatal(rt, err)
	}
	e.With(func(s *stacktest.State) {
		if len(s.Uploads) != 2 || s.Uploads[0].File.Mode != 0o400 || s.Uploads[1].File.Mode != 0o444 {
			t.Error(s.Uploads)
		}
		for _, u := range s.Uploads {
			if u.Container != "workfort-network-writer" || u.Dir != stack.NetworkDir || u.File.UID != 1000 || u.File.GID != 1000 {
				t.Error(u)
			}
		}
		if len(s.Containers) != 0 || s.Volumes[stack.NetworkVolume][stack.LabelLocal] != "1" {
			t.Error(s.Containers, s.Volumes)
		}
	})
	calls := e.Calls()
	if slices.Index(calls, "remove_volume workfort-network") > slices.Index(calls, "create_volume workfort-network") {
		t.Error(calls)
	}
	spec := stack.NewContainerSpec("x", "y")
	rt.Apply(&spec)
	if len(spec.Env) != 2 || spec.Mounts[0] != stack.VolumeMount(stack.NetworkVolume, stack.NetworkDir, true) {
		t.Error(spec)
	}

	// No settings: no files, no volume.
	rt, err = stack.WriteRuntime(t.Context(), e, "tools-updater", stack.NetworkConfig{})
	if ok, _ := e.VolumeExists(t.Context(), stack.NetworkVolume); err != nil || ok || rt.Volume != "" || rt.Env != nil {
		t.Error(rt, err, ok)
	}
	// A failed upload leaves no container that keeps the volume in use.
	e.With(func(s *stacktest.State) { s.UploadFailures["v-writer"] = "disk full" })
	if _, err := stack.WriteRuntimeTo(t.Context(), e, "i", corp(), "v"); err == nil || err.Error() != "disk full" {
		t.Error(err)
	}
	e.With(func(s *stacktest.State) {
		if len(s.Containers) != 0 {
			t.Error(s.Containers)
		}
	})
}
