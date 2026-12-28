// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

func ptr[T any](v T) *T { return &v }

func TestTheManifestIsTheOneOfTheRustApp(t *testing.T) {
	want, err := os.ReadFile("../../../../../src-tauri/local-stack.json")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(want, manifestJSON) {
		t.Fatal("copy src-tauri/local-stack.json to go/scope/internal/local/stack/local-stack.json")
	}
}

func manifest(t *testing.T) *Manifest {
	t.Helper()
	m, err := ParseManifest(manifestJSON)
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func TestManifestContents(t *testing.T) {
	m := manifest(t)
	if len(m.AllImages()) != 8 || m.Service("pylon").Owner != "10001:10001" || m.Service("combine").Port("ssh").Container != 23231 {
		t.Error(m)
	}
	// Combine v0.70.0 and later write 64-bit numbers as strings, which Flow reads
	// since v0.130.0.
	combine, ok1 := ParseVersion(ImageVersion(m.Service("combine").Image))
	flow, ok2 := ParseVersion(ImageVersion(m.Service("flow").Image))
	if !ok1 || !ok2 || combine.Compare(Version{Minor: 70}) >= 0 && flow.Compare(Version{Minor: 130}) < 0 {
		t.Error(combine, flow)
	}
	for _, k := range Keepers {
		if s, ok := m.Keepers[k]; !ok || s.Enabled {
			t.Error(k, "must be there and off")
		}
	}
	if !slices.Equal(m.Keepers["login-keeper"].Kinds, []string{"claude-acp", "agy-acp", "github-copilot"}) {
		t.Error(m.Keepers)
	}
	if p := m.Service("hive").PeerPath; p == nil || *p != "" {
		t.Error("an empty peer path is not a missing one")
	}
	if m.Service("flow").PeerPath != nil {
		t.Error("flow is no peer")
	}
}

func TestTheTestingVariableOnlySwitchesKnownKeepersOn(t *testing.T) {
	base := manifest(t)
	m, r := base.WithKeepersOn(" login-keeper, nope ,,login-keeper")
	if !m.KeeperEnabled("login-keeper") || m.KeeperEnabled("auth-keeper") || base.KeeperEnabled("login-keeper") {
		t.Error(m.Keepers, base.Keepers)
	}
	if !slices.Equal(r.SwitchedOn, []string{"login-keeper"}) || !slices.Equal(r.Unknown, []string{"nope"}) {
		t.Error(r)
	}
	if still, _ := m.WithKeepersOn(""); !still.KeeperEnabled("login-keeper") || len(still.Keepers["login-keeper"].Kinds) != 3 {
		t.Error("an empty list changed something")
	}
	if fromEnvironment(base, "x,y").KeeperEnabled("auth-keeper") {
		t.Error("unknown names switched a keeper on")
	}
}

func TestManifestIsChecked(t *testing.T) {
	for want, change := range map[string]func(m map[string]any){
		"unsupported stack manifest schema x": func(m map[string]any) { m["schema"] = "x" },
		"unknown keeper nope":                 func(m map[string]any) { m["keepers"].(map[string]any)["nope"] = map[string]any{"enabled": true} },
		"missing service pylon":               func(m map[string]any) { m["services"] = m["services"].([]any)[1:] },
		"is not sha256:<64 hex>": func(m map[string]any) {
			m["adjutant"].(map[string]any)["acp"].(map[string]any)["digest"] = "sha256:short"
		},
		"outside the block": func(m map[string]any) { m["port_block"].(map[string]any)["size"] = 5 },
	} {
		var v map[string]any
		if err := json.Unmarshal(manifestJSON, &v); err != nil {
			t.Fatal(err)
		}
		change(v)
		b, _ := json.Marshal(v)
		if _, err := ParseManifest(b); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v", want, err)
		}
	}
}

const d1 = "sha256:1111111111111111111111111111111111111111111111111111111111111111"

func TestDigestPinsReplaceTheTag(t *testing.T) {
	for _, c := range []struct {
		image  string
		digest *string
		want   string
	}{
		{"ghcr.io/work-fort/pylon:v0.21.0", ptr("sha256:abc"), "ghcr.io/work-fort/pylon@sha256:abc"},
		{"localhost:5000/pylon", ptr("sha256:abc"), "localhost:5000/pylon@sha256:abc"},
		{"ghcr.io/work-fort/pylon:v0.21.0", nil, "ghcr.io/work-fort/pylon:v0.21.0"},
		{"ghcr.io/work-fort/pylon:v0.21.0", ptr(" "), "ghcr.io/work-fort/pylon:v0.21.0"},
	} {
		if got := (ImageRef{c.image, c.digest}).Reference(); got != c.want {
			t.Error(got)
		}
	}
	if ImageRepo("localhost:5000/x:v1@"+d1) != "localhost:5000/x" || ImageVersion("localhost:5000/x:v1@"+d1) != "v1" ||
		ImageVersion("localhost:5000/x") != "" {
		t.Error("image parts")
	}
}

func TestChannelUpdatesMustBePinnedCompatibleAndNewer(t *testing.T) {
	const repo = "ghcr.io/work-fort/pylon:"
	for _, c := range []struct {
		have   *string
		image  string
		digest *string
		want   bool
	}{
		{nil, repo + "v0.21.3", ptr(d1), true},
		// Same version, rebuilt: only when this build pins no digest.
		{nil, repo + "v0.21.0", ptr(d1), true},
		{ptr(d1), repo + "v0.21.0", ptr(d1), false},
		{nil, repo + "v0.21.3", nil, false},
		{nil, repo + "v0.21.3", ptr("sha256:abc"), false},
		{nil, "ghcr.io/evil/pylon:v0.21.3", ptr(d1), false},
		{nil, repo + "v0.19.9", ptr(d1), false},
		{nil, repo + "v0.22.0", ptr(d1), false},
		{nil, repo + "v0.21.0-rc.1", ptr(d1), false},
		{nil, repo + "latest", ptr(d1), false},
	} {
		if got := CompatibleUpdate(ImageRef{repo + "v0.21.0", c.have}, ImageRef{c.image, c.digest}); got != c.want {
			t.Error(c.image, got)
		}
	}
}

func TestVersionsAreOrdered(t *testing.T) {
	order := []string{"1.0.0-1", "1.0.0-2", "1.0.0-10", "1.0.0-a", "1.0.0-a.1", "v1.0.0", "1.0.1", "1.10.0"}
	for i := range order[1:] {
		a, ok1 := ParseVersion(order[i])
		b, ok2 := ParseVersion(order[i+1])
		if !ok1 || !ok2 || a.Compare(b) >= 0 || b.Compare(a) <= 0 || a.Compare(a) != 0 {
			t.Error(order[i], order[i+1])
		}
	}
	for _, bad := range []string{"", "1.0", "01.0.0", "vv1.0.0", "1.0.0-01", "1.0.0-"} {
		if _, ok := ParseVersion(bad); ok {
			t.Error(bad)
		}
	}
}

func TestChannelOverlayAppliesOnlyCompatibleEntries(t *testing.T) {
	m := manifest(t)
	newer := func(id string) ImageRef {
		r, _ := m.ComponentImage(id)
		v, _ := ParseVersion(ImageVersion(r.Image))
		return ImageRef{fmt.Sprintf("%s:v%d.%d.%d", ImageRepo(r.Image), v.Major, v.Minor, v.Patch+1), ptr(d1)}
	}
	ch := &ChannelManifest{ChannelSchema, map[string]ImageRef{
		"hive": newer("hive"), "adjutant-acp": newer("adjutant-acp"),
		"flow": {"ghcr.io/work-fort/flow:v1.0.0", ptr(d1)}, "nope": {"ghcr.io/work-fort/nope:v1.0.0", ptr(d1)},
	}}
	out, applied := m.WithChannel(ch)
	if !slices.Equal(applied, []string{"adjutant-acp", "hive"}) || out.Service("hive").Reference() != "ghcr.io/work-fort/hive@"+d1 ||
		out.Service("flow").Image != m.Service("flow").Image || out.Adjutant.ACP != ch.Images["adjutant-acp"] {
		t.Error(applied, out)
	}
	if m.Service("hive").Digest != nil {
		t.Error("the overlay changed the manifest it is based on")
	}
	ch.Schema = "x"
	if _, applied := m.WithChannel(ch); len(applied) != 0 {
		t.Error(applied)
	}
}

// The text is what serde_json makes of the same spec in the Rust app. If this
// changes, every user's containers are recreated when they change apps.
func TestFingerprintHashesTheJSONOfTheRustApp(t *testing.T) {
	s := NewContainerSpec("workfort-flow", "img")
	s.Labels["ignored"] = "x"
	if got, want := string(canonicalSpec(&s)), `{"name":"workfort-flow","image":"img","entrypoint":null,"cmd":[],"env":[],"user":null,"labels":{},`+
		`"mounts":[],"ports":[],"network":"Default","cap_drop":[],"security_opt":[],"restart_policy":null,"extra_hosts":[]}`; got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	s.Entrypoint, s.Cmd = []string{"a"}, []string{"<b>&\"\\\n\x01\u2028"}
	s.Env = []EnvVar{{"K", "v"}, {"L", ""}}
	s.User, s.RestartPolicy = "1000:1000", "unless-stopped"
	s.Mounts = []Mount{VolumeMount("v", "/v", true), SharedBindMount("/s", "/t", false)}
	s.Ports = []PortPublish{{1, "127.0.0.1", 2}}
	s.Network = NetworkAttach{Name: "n", Aliases: []string{"x"}}
	if got, want := string(canonicalSpec(&s)), `{"name":"workfort-flow","image":"img","entrypoint":["a"],"cmd":["<b>&\"\\\n\u0001`+"\u2028"+`"],`+
		`"env":[["K","v"],["L",""]],"user":"1000:1000","labels":{},`+
		`"mounts":[{"kind":"Volume","source":"v","target":"/v","read_only":true},{"kind":"Bind","source":"/s","target":"/t","read_only":false,"shared_label":true}],`+
		`"ports":[{"container_port":1,"host_ip":"127.0.0.1","host_port":2}],"network":{"Named":{"name":"n","aliases":["x"]}},`+
		`"cap_drop":[],"security_opt":[],"restart_policy":"unless-stopped","extra_hosts":[]}`; got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	if fp := SpecFingerprint(&s); len(fp) != 16 || fp == SpecFingerprint(ptr(NewContainerSpec("workfort-flow", "img"))) {
		t.Error(fp)
	}
}

// --- state

func TestStateFiles(t *testing.T) {
	p := NewLocalPaths(t.TempDir())
	if v, err := p.WizardGet(); v != nil || err != nil {
		t.Error(v, err)
	}
	if err := p.WizardSet(json.RawMessage(`{"step":"a<b","done":["preflight"]}`)); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(p.Wizard())
	if want := "{\n  \"step\": \"a<b\",\n  \"done\": [\n    \"preflight\"\n  ]\n}"; string(b) != want {
		t.Errorf("%s", b)
	}
	if err := p.WizardSet(json.RawMessage(`"` + strings.Repeat("x", maxWizard) + `"`)); err == nil || err.Error() != "wizard state is too large" {
		t.Error(err)
	}
	if err := p.WizardSet(json.RawMessage("null")); err != nil {
		t.Fatal(err)
	}
	if v, err := p.WizardGet(); v != nil || err != nil {
		t.Error(v, err)
	}
	if q, err := p.QuitPolicyGet(); q.StopOnQuit || err != nil {
		t.Error(q, err)
	}
	if err := p.QuitPolicySet(QuitPolicy{true}); err != nil {
		t.Fatal(err)
	}
	if q, err := p.QuitPolicyGet(); !q.StopOnQuit || err != nil {
		t.Error(q, err)
	}
}

func TestConfigFormat(t *testing.T) {
	p := NewLocalPaths(t.TempDir())
	if c, err := p.LoadConfig(); c != nil || err != nil {
		t.Error(c, err)
	}
	want := &LocalConfig{EngineEndpoint: "unix:///x", EngineFlavor: "docker", PortBase: 16180, HostAlias: "h", Initialized: true}
	if err := p.SaveConfig(want); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(p.Config())
	if text := "{\n  \"engine_endpoint\": \"unix:///x\",\n  \"engine_flavor\": \"docker\",\n  \"port_base\": 16180,\n  \"host_alias\": \"h\",\n" +
		"  \"initialized\": true,\n  \"initialized_at\": null,\n  \"max_workers\": null,\n  \"game_port\": null,\n  \"app_gateway\": false\n}"; string(b) != text {
		t.Errorf("%s", b)
	}
	if got, err := p.LoadConfig(); err != nil || *got != *want {
		t.Error(got, err)
	}
	if err := os.WriteFile(p.Config(), []byte(`{"engine_flavor":"docker"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := p.LoadConfig(); err == nil || !strings.Contains(err.Error(), "missing field `engine_endpoint`") {
		t.Error(err)
	}
}

func TestClientSecretOnlyForTheLocalFort(t *testing.T) {
	p := NewLocalPaths(t.TempDir())
	p.FileSecrets = true
	if s := ClientSecretForIssuer(p, "http://127.0.0.1:16180"); s != "" {
		t.Error(s)
	}
	f := NewLocalFortEntry("http://127.0.0.1:16180")
	if f.Name != "Local WorkFort" || f.Local || !f.Managed || f.RedirectURI != "http://127.0.0.1:16199/auth/callback" {
		t.Error(f)
	}
	if err := errors.Join(p.Write(p.Fort(), f), p.Secrets().Set(OIDCClientSecretKey("local"), "s3cret")); err != nil {
		t.Fatal(err)
	}
	if s := ClientSecretForIssuer(p, " http://127.0.0.1:16180/ "); s != "s3cret" {
		t.Error(s)
	}
	if s := ClientSecretForIssuer(p, "https://other.example"); s != "" {
		t.Error("the secret went to another issuer")
	}
}

// --- secrets

type fakeKeychain struct {
	items       map[string]string
	broken      bool
	tooLongFrom int
}

func (f *fakeKeychain) Get(key string) (string, bool, error) {
	if f.broken {
		return "", false, errors.New("keychain: unavailable")
	}
	v, ok := f.items[key]
	return v, ok, nil
}
func (f *fakeKeychain) Set(key, value string) error {
	if f.broken || f.tooLongFrom > 0 && len(value) >= f.tooLongFrom {
		return errors.New("keychain: unavailable")
	}
	f.items[key] = value
	return nil
}
func (f *fakeKeychain) Delete(key string) error {
	if f.broken {
		return errors.New("keychain: unavailable")
	}
	delete(f.items, key)
	return nil
}

func TestKeychainIsPreferredAndNoFileIsLeft(t *testing.T) {
	dir := t.TempDir()
	kc := &fakeKeychain{items: map[string]string{}, tooLongFrom: 10}
	s := NewSecretStore(kc, dir)
	if err := (FileSecrets{dir}).Set("k", "old copy"); err != nil {
		t.Fatal(err)
	}
	if err := s.Set("k", "v"); err != nil {
		t.Fatal(err)
	}
	if v, ok, err := s.Get("k"); v != "v" || !ok || err != nil || kc.items["k"] != "v" {
		t.Error(v, ok, err)
	}
	if left, _ := os.ReadDir(dir); len(left) != 0 {
		t.Error("a plaintext copy stayed:", left)
	}
	// A value too long for the keychain must not leave the older one in front.
	if err := s.Set("k", "a longer value"); err != nil {
		t.Fatal(err)
	}
	if v, _, _ := s.Get("k"); v != "a longer value" {
		t.Error(v)
	}
	if err := s.Delete("k"); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := s.Get("k"); ok || err != nil {
		t.Error(ok, err)
	}
}

func TestFallsBackToA0600FileWithoutAKeychain(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "secrets")
	s := NewSecretStore(&fakeKeychain{broken: true}, dir)
	key := OIDCClientSecretKey("local")
	if err := s.Set(key, "s3cret"); err != nil {
		t.Fatal(err)
	}
	if v, ok, err := s.Get(key); v != "s3cret" || !ok || err != nil {
		t.Error(v, ok, err)
	}
	path := filepath.Join(dir, "oidc.client_secret.local")
	if err := os.Chmod(path, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := s.Set(key, "s3cret"); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(path); string(b) != "s3cret" || err != nil {
		t.Errorf("%q %v", b, err)
	}
	if runtime.GOOS != "windows" {
		for p, want := range map[string]os.FileMode{path: 0o600, dir: 0o700} {
			if i, err := os.Stat(p); err != nil || i.Mode().Perm() != want {
				t.Error(p, i.Mode(), err)
			}
		}
	}
	if left, _ := os.ReadDir(dir); len(left) != 1 {
		t.Error("temporary files stayed:", left)
	}
	// A broken keychain must not block deleting the file copy (local_reset).
	if err := s.Delete(key); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := s.Get(key); ok || err != nil {
		t.Error(ok, err)
	}
	if got := (FileSecrets{"d"}).path("a/b é.c-D_1"); got != filepath.Join("d", "a_b__.c-D_1") {
		t.Error(got)
	}
}

func TestKeeperKeys(t *testing.T) {
	s := NewSecretStore(nil, t.TempDir())
	if err := errors.Join(s.Set(KeeperKeyName("auth-keeper"), "k"), s.Set(KeeperKeyName("login-keeper"), " ")); err != nil {
		t.Fatal(err)
	}
	if ok, err := KeeperKeysPresent(s); ok || err != nil {
		t.Error("a blank key counts", err)
	}
	if err := s.Set(KeeperKeyName("login-keeper"), "k"); err != nil {
		t.Fatal(err)
	}
	if ok, err := KeeperKeysPresent(s); !ok || err != nil {
		t.Error(ok, err)
	}
}

func TestSecurityToolText(t *testing.T) {
	line, err := securitySetCommand(KeychainService, "network-config", `{"a":"b c"}`)
	if err != nil || line != "add-generic-password -U -s dev.workfort.local -a network-config -X 7b2261223a22622063227d\n" {
		t.Error(line, err)
	}
	for _, bad := range [][2]string{{"a b", "v"}, {"a\nb", "v"}, {"k", ""}, {"k", strings.Repeat("x", 2000)}} {
		if _, err := securitySetCommand(KeychainService, bad[0], bad[1]); err == nil {
			t.Error(bad[0], "accepted")
		}
	}
	for out, want := range map[string]string{
		"keychain: \"x\"\npassword: \"a\"b\\c\"\n":     `a"b\c`,
		"password: 0x68C3A9  \"h\\303\\251\"\n":        "hé",
		"class: \"genp\"\npassword: \"0x68\"\nmore:\n": "0x68",
		"password: \n": "",
	} {
		if got, err := securityPassword(out); got != want || err != nil {
			t.Errorf("%q: %q %v", out, got, err)
		}
	}
	if _, err := securityPassword("nothing"); err == nil {
		t.Error("no password line accepted")
	}
}
