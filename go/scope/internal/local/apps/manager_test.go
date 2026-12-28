// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
	"github.com/Work-Fort/Scope/go/scope/internal/local/stack/stacktest"
)

var testOidc = OidcContext{
	Issuer: "http://127.0.0.1:16180", Audience: "workfort-local", JwksURL: "http://pylon:18000/.well-known/jwks.json",
}

// testSpec is what the App Store sends.
func testSpec(t *testing.T, bindRequired bool) *AppInstallSpec {
	t.Helper()
	var s AppInstallSpec
	err := json.Unmarshal(fmt.Appendf(nil, `{
		"name": "notes", "label": "Notes", "version": "1.2.0",
		"container": {
			"image": "ghcr.io/acme/notes:1.2.0", "platforms": ["linux/amd64", "linux/arm64"], "port": 8080,
			"volumes": [
				{"name": "data", "mount_path": "/data", "kind": "data", "description": "d"},
				{"name": "media", "mount_path": "/media", "kind": "bind", "read_only": true, "required": %t}
			],
			"env": [
				{"name": "OIDC_ISSUER", "required": true, "default": "${WORKFORT_OIDC_ISSUER}"},
				{"name": "OIDC_AUDIENCE", "default": "${WORKFORT_OIDC_AUDIENCE}"},
				{"name": "OIDC_JWKS_URL", "default": "${WORKFORT_OIDC_JWKS_URL}"},
				{"name": "SESSION_KEY", "required": true, "secret": true, "generate": "random32"},
				{"name": "SMTP_PASSWORD", "secret": true, "default": null},
				{"name": "LOG_LEVEL", "default": "info"}
			]
		}}`, bindRequired), &s)
	if err != nil {
		t.Fatal(err)
	}
	return &s
}

func noneStored(string) (string, bool) { return "", false }

func envOf(t *testing.T, c *stack.ContainerSpec, name string) string {
	t.Helper()
	v, ok := c.EnvValue(name)
	if !ok {
		t.Fatalf("%s is not set", name)
	}
	return v
}

func wantError(t *testing.T, err error, part string) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), part) {
		t.Fatalf("got error %v, want one with %q", err, part)
	}
}

func must[T any](t *testing.T) func(v T, err error) T {
	return func(v T, err error) T {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
		return v
	}
}

func TestNamesMustBeSlugsAndNotCoreServices(t *testing.T) {
	for _, ok := range []string{"notes", "my-app2", "2048"} {
		if err := validateName(ok); err != nil {
			t.Error(err)
		}
	}
	for _, bad := range []string{"", "-x", "Notes", "a_b", "a b", "a/b", "../x", "é", strings.Repeat("a", 41)} {
		if validateName(bad) == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
	for _, core := range []string{"pylon", "sharkfin", "hive", "flow", "combine", "scope"} {
		wantError(t, validateName(core), "core service")
	}
}

func TestImagesMustBePinned(t *testing.T) {
	zeros, as := strings.Repeat("0", 64), strings.Repeat("a", 64)
	for _, ok := range []string{
		"ghcr.io/acme/notes:1.2.0", "notes:v1", "localhost:5000/notes:1.0",
		"ghcr.io/acme/notes@sha256:" + as,
		"ghcr.io/acme/notes:1.0@sha256:" + zeros,
		"localhost:5000/notes:1.0@sha256:" + zeros,
		"localhost:5000/notes@sha256:" + zeros,
		"ghcr.io/acme/notes:latest@sha256:" + zeros,
	} {
		if err := validateImage(ok); err != nil {
			t.Error(err)
		}
	}
	for _, bad := range []string{
		"notes", "ghcr.io/acme/notes", "ghcr.io/acme/notes:latest", "localhost:5000/notes", "notes:", "notes:1 0",
		"ghcr.io/acme/notes@sha256:abc",
		"ghcr.io/acme/notes@sha256:" + strings.ToUpper(as),
		"ghcr.io/acme/notes:1.0@sha256:abc", "ghcr.io/acme/notes:1.0@",
		"ghcr.io/acme/notes:1.0@sha256:" + as[1:],
		"ghcr.io/acme/notes:1.0@sha256:a" + as,
		"ghcr.io/acme/notes:1.0@sha512:" + as,
		"ghcr.io/acme/notes:@sha256:" + as,
		"ghcr.io/acme/notes:-1@sha256:" + as,
		"ghcr.io/acme/@sha256:" + as,
		"@sha256:" + as,
		"notes:1.0@sha256:" + as + "@sha256:" + as,
	} {
		if validateImage(bad) == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
}

func TestPlatformMustMatchTheEngine(t *testing.T) {
	for _, ok := range [][]string{{"linux/arm64/v8"}, {"linux/amd64", "linux/arm64"}} {
		if err := checkPlatform(ok, "linux", "arm64"); err != nil {
			t.Error(err)
		}
	}
	wantError(t, checkPlatform([]string{"linux/amd64"}, "linux", "arm64"), "linux/arm64")
	wantError(t, checkPlatform([]string{"linux/amd6"}, "", "amd64"), "linux/amd64")
	if err := checkPlatform([]string{"linux/amd64"}, " ", "amd64"); err != nil {
		t.Error(err)
	}
}

func TestSpecValidation(t *testing.T) {
	for name, change := range map[string]func(s *AppInstallSpec){
		"latest":          func(s *AppInstallSpec) { s.Container.Image = "ghcr.io/acme/notes:latest" },
		"core name":       func(s *AppInstallSpec) { s.Name = "flow" },
		"same mount":      func(s *AppInstallSpec) { s.Container.Volumes[1].MountPath = "/data" },
		"mount above":     func(s *AppInstallSpec) { s.Container.Volumes[1].MountPath = "/a/../etc" },
		"root mount":      func(s *AppInstallSpec) { s.Container.Volumes[1].MountPath = "/" },
		"same volume":     func(s *AppInstallSpec) { s.Container.Volumes[1].Name = "data" },
		"volume name":     func(s *AppInstallSpec) { s.Container.Volumes[0].Name = "../x" },
		"volume kind":     func(s *AppInstallSpec) { s.Container.Volumes[0].Kind = "" },
		"variable":        func(s *AppInstallSpec) { s.Container.Env[0].Name = "1BAD" },
		"same variable":   func(s *AppInstallSpec) { s.Container.Env[0].Name = "LOG_LEVEL" },
		"generator":       func(s *AppInstallSpec) { g := "uuid"; s.Container.Env[0].Generate = &g },
		"no port":         func(s *AppInstallSpec) { s.Container.Port = 0 },
		"no platform":     func(s *AppInstallSpec) { s.Container.Platforms = nil },
		"relative health": func(s *AppInstallSpec) { h := "health"; s.Container.HealthPath = &h },
		"empty health":    func(s *AppInstallSpec) { h := ""; s.Container.HealthPath = &h },
	} {
		s := testSpec(t, false)
		if err := validateSpec(s); err != nil {
			t.Fatal(err)
		}
		if change(s); validateSpec(s) == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestAssemblesEnvVolumesLabelsAndNetwork(t *testing.T) {
	host := t.TempDir()
	inputs := AppInstallInputs{
		Env:   map[string]string{"SMTP_PASSWORD": " hunter22 ", "UNKNOWN": "x"},
		Binds: map[string]string{"media": host},
	}
	a := must[*assembled](t)(assemble(testSpec(t, true), inputs, testOidc, noneStored))
	c := &a.container
	if c.Name != "workfort-app-notes" || c.RestartPolicy != "unless-stopped" || !slices.Equal(c.SecurityOpt, []string{"no-new-privileges"}) {
		t.Errorf("container %+v", c)
	}
	if want := map[string]string{"dev.workfort.local": "1", "dev.workfort.app": "notes"}; !reflect.DeepEqual(c.Labels, want) {
		t.Errorf("labels %v", c.Labels)
	}
	if want := (stack.NetworkAttach{Name: "workfort-local", Aliases: []string{"workfort-app-notes"}}); !reflect.DeepEqual(c.Network, want) {
		t.Errorf("network %v", c.Network)
	}
	for name, want := range map[string]string{
		"OIDC_ISSUER": testOidc.Issuer, "OIDC_AUDIENCE": testOidc.Audience, "OIDC_JWKS_URL": testOidc.JwksURL,
		"LOG_LEVEL": "info", "SMTP_PASSWORD": "hunter22",
	} {
		if got := envOf(t, c, name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	key := envOf(t, c, "SESSION_KEY")
	if !isLowerHex64(key) || key == random32() {
		t.Errorf("generated %q", key)
	}
	if _, ok := c.EnvValue("UNKNOWN"); ok {
		t.Error("a variable that the app doesn't have was set")
	}
	mounts := []stack.Mount{stack.VolumeMount("workfort-app-notes-data", "/data", false), stack.BindMount(host, "/media", true)}
	if !slices.Equal(c.Mounts, mounts) || !slices.Equal(a.dataVolumes, []string{"workfort-app-notes-data"}) {
		t.Errorf("mounts %v, volumes %v", c.Mounts, a.dataVolumes)
	}
	want := []secretValue{{"app.notes.env.SESSION_KEY", key}, {"app.notes.env.SMTP_PASSWORD", "hunter22"}}
	if !slices.Equal(a.secrets, want) {
		t.Error("the secrets differ")
	}
	if s := fmt.Sprintf("%v %+v %#v", inputs, inputs, inputs); strings.Contains(s, "hunter22") {
		t.Error("printing the inputs shows a secret")
	}
}

func TestBindVolumesNeedExistingAbsoluteDirectories(t *testing.T) {
	_, err := assemble(testSpec(t, true), AppInstallInputs{}, testOidc, noneStored)
	wantError(t, err, "media")
	// Optional and empty: no mount.
	a := must[*assembled](t)(assemble(testSpec(t, false), AppInstallInputs{}, testOidc, noneStored))
	if len(a.container.Mounts) != 1 {
		t.Errorf("mounts %v", a.container.Mounts)
	}
	dir := t.TempDir()
	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"relative/dir", filepath.Join(dir, "missing"), dir + "/../" + filepath.Base(dir), file, dir + "\x00"} {
		in := AppInstallInputs{Binds: map[string]string{"media": bad}}
		if _, err := assemble(testSpec(t, false), in, testOidc, noneStored); err == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
}

func TestRequiredEnvAndUnknownPlaceholdersAreRejected(t *testing.T) {
	s := testSpec(t, false)
	s.Container.Env = append(s.Container.Env, AppEnvVar{Name: "API_TOKEN", Required: true})
	_, err := assemble(s, AppInstallInputs{}, testOidc, noneStored)
	wantError(t, err, "API_TOKEN is required")
	s = testSpec(t, false)
	s.Container.Env = append(s.Container.Env, AppEnvVar{Name: "X", Default: "${WORKFORT_SOMETHING}"})
	_, err = assemble(s, AppInstallInputs{}, testOidc, noneStored)
	wantError(t, err, "placeholder")
}

func TestRedactHidesSecretValues(t *testing.T) {
	if got := redact("token=abcd1234 x abcd ok", []string{"abcd", "abcd1234", "x"}); got != "token=[redacted] x [redacted] ok" {
		t.Error(got)
	}
}

type harness struct {
	*manager
	fake *stacktest.Engine
}

func newHarness(t *testing.T) harness {
	paths := stack.NewLocalPaths(t.TempDir())
	paths.FileSecrets = true
	e := stacktest.New()
	e.With(func(s *stacktest.State) { s.Networks[stack.Network] = map[string]string{} })
	return harness{&manager{
		engine: e, paths: paths, secrets: paths.Secrets(),
		readyTimeout: 50 * time.Millisecond, readyInterval: time.Millisecond,
	}, e}
}

// readyAfter answers on the nth call.
func readyAfter(n int) (appProbe, *int) {
	calls := 0
	return func(context.Context, string, string) (bool, error) {
		calls++
		return calls >= n, nil
	}, &calls
}

func (h harness) installNotes(t *testing.T, inputs AppInstallInputs) *InstallResult {
	t.Helper()
	ready, _ := readyAfter(1)
	return must[*InstallResult](t)(h.install(t.Context(), testSpec(t, false), inputs, testOidc, ready))
}

func (h harness) secret(t *testing.T, name string) string {
	t.Helper()
	v, _, err := h.secrets.Get("app.notes.env." + name)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func TestInstallRunsTheContainerAndStoresSecrets(t *testing.T) {
	h := newHarness(t)
	ready, probes := readyAfter(3)
	r := must[*InstallResult](t)(h.install(t.Context(), testSpec(t, false), AppInstallInputs{}, testOidc, ready))
	if r.URL != "http://workfort-app-notes:8080" || *probes != 3 {
		t.Errorf("url %s after %d probes", r.URL, *probes)
	}
	calls := h.fake.Calls()
	for _, want := range []string{"pull ghcr.io/acme/notes:1.2.0", "create_volume workfort-app-notes-data", "start workfort-app-notes"} {
		if !slices.Contains(calls, want) {
			t.Errorf("no %q in %v", want, calls)
		}
	}
	h.fake.With(func(s *stacktest.State) {
		if l := s.Volumes["workfort-app-notes-data"]; l[LabelApp] != "notes" || l[stack.LabelLocal] != "1" {
			t.Errorf("volume labels %v", l)
		}
	})
	created := h.fake.Created("workfort-app-notes")
	key := envOf(t, &created, "SESSION_KEY")
	if h.secret(t, "SESSION_KEY") != key {
		t.Error("the generated secret was not stored")
	}
	// The record never holds secret values.
	record := string(must[[]byte](t)(os.ReadFile(filepath.Join(h.paths.Dir, "apps", "notes.json"))))
	if strings.Contains(record, key) || !strings.Contains(record, "app.notes.env.SESSION_KEY") {
		t.Error("wrong record")
	}
	list := must[[]AppStatus](t)(h.list(t.Context()))
	if len(list) != 1 || list[0].State != "running" || list[0].Label != "Notes" || *list[0].URL != r.URL {
		t.Errorf("list %+v", list)
	}

	// Reinstall keeps the generated secret.
	h.installNotes(t, AppInstallInputs{})
	again := h.fake.Created("workfort-app-notes")
	if envOf(t, &again, "SESSION_KEY") != key {
		t.Error("the secret changed on reinstall")
	}
}

func TestADigestReachesTheEngineWholeAndIsPulledOnce(t *testing.T) {
	h := newHarness(t)
	s := testSpec(t, false)
	s.Container.Image = "ghcr.io/acme/notes:1.2.0@sha256:" + strings.Repeat("a", 64)
	for range 2 {
		ready, _ := readyAfter(1)
		must[*InstallResult](t)(h.install(t.Context(), s, AppInstallInputs{}, testOidc, ready))
		if got := h.fake.Created("workfort-app-notes").Image; got != s.Container.Image {
			t.Error(got)
		}
		if err := h.uninstall(t.Context(), "notes", false); err != nil {
			t.Fatal(err)
		}
	}
	pulls := 0
	for _, c := range h.fake.Calls() {
		if strings.HasPrefix(c, "pull ") {
			pulls++
		}
	}
	if pulls != 1 {
		t.Errorf("%d pulls", pulls)
	}
}

func TestInstallChecksPlatformNetworkAndReadiness(t *testing.T) {
	ready, _ := readyAfter(1)
	h := newHarness(t)
	s := testSpec(t, false)
	s.Container.Platforms = []string{"linux/arm64"}
	_, err := h.install(t.Context(), s, AppInstallInputs{}, testOidc, ready)
	wantError(t, err, "linux/amd64")
	h.fake.With(func(s *stacktest.State) {
		if len(s.Created) != 0 {
			t.Error("a container was created")
		}
	})

	h = newHarness(t)
	h.fake.With(func(s *stacktest.State) { clear(s.Networks) })
	_, err = h.install(t.Context(), testSpec(t, false), AppInstallInputs{}, testOidc, ready)
	wantError(t, err, "not running")

	// Never ready: gives up with the (redacted) end of the log.
	h = newHarness(t)
	h.fake.With(func(s *stacktest.State) {
		s.Logs["workfort-app-notes"] = []string{"login with pa55word! failed"}
	})
	never, _ := readyAfter(math.MaxInt)
	in := AppInstallInputs{Env: map[string]string{"SMTP_PASSWORD": "pa55word!"}}
	_, err = h.install(t.Context(), testSpec(t, false), in, testOidc, never)
	wantError(t, err, "notes did not answer /ui/health in time: login with [redacted] failed")
	// A failed install can still be uninstalled.
	if list := must[[]AppStatus](t)(h.list(t.Context())); len(list) != 1 {
		t.Errorf("list %v", list)
	}

	h = newHarness(t)
	h.fake.With(func(s *stacktest.State) { s.StartFailures["workfort-app-notes"] = "bad value pa55word!" })
	_, err = h.install(t.Context(), testSpec(t, false), in, testOidc, ready)
	wantError(t, err, "starting workfort-app-notes: bad value [redacted]")
}

func TestStartStopLogsAndStatus(t *testing.T) {
	h := newHarness(t)
	h.installNotes(t, AppInstallInputs{Env: map[string]string{"SMTP_PASSWORD": "s3cretvalue"}})
	if s := must[*AppStatus](t)(h.stop(t.Context(), "notes")); s.State != "stopped" {
		t.Error(s.State)
	}
	if s := must[*AppStatus](t)(h.start(t.Context(), "notes")); s.State != "running" {
		t.Error(s.State)
	}
	h.fake.With(func(s *stacktest.State) {
		s.Logs["workfort-app-notes"] = []string{"a", "using s3cretvalue", "c"}
	})
	if got := must[string](t)(h.logs(t.Context(), "notes", 2)); got != "using [redacted]\nc" {
		t.Errorf("logs %q", got)
	}
	_, err := h.status(t.Context(), "other")
	wantError(t, err, "other is not installed")
	_, err = h.logs(t.Context(), "../etc", 10)
	wantError(t, err, "must match")
}

func TestUninstallRemovesEverythingButDataUnlessAsked(t *testing.T) {
	h := newHarness(t)
	in := AppInstallInputs{Env: map[string]string{"SMTP_PASSWORD": "pw-1234"}}
	dataVolume := func() (ok bool) {
		h.fake.With(func(s *stacktest.State) { _, ok = s.Volumes["workfort-app-notes-data"] })
		return ok
	}
	h.installNotes(t, in)
	if err := h.uninstall(t.Context(), "notes", false); err != nil {
		t.Fatal(err)
	}
	if !dataVolume() {
		t.Error("the data is gone")
	}
	if h.secret(t, "SESSION_KEY") != "" || h.secret(t, "SMTP_PASSWORD") != "" {
		t.Error("a secret stayed")
	}
	if list := must[[]AppStatus](t)(h.list(t.Context())); len(list) != 0 {
		t.Errorf("list %v", list)
	}

	h.installNotes(t, in)
	// Twice: it can be repeated.
	for range 2 {
		if err := h.uninstall(t.Context(), "notes", true); err != nil {
			t.Fatal(err)
		}
	}
	if dataVolume() {
		t.Error("the data stayed")
	}
}

func TestForgetAllDeletesEverySecretAndRecord(t *testing.T) {
	h := newHarness(t)
	h.installNotes(t, AppInstallInputs{})
	if h.secret(t, "SESSION_KEY") == "" {
		t.Fatal("no secret")
	}
	if err := ForgetAll(h.paths, h.secrets); err != nil {
		t.Fatal(err)
	}
	if h.secret(t, "SESSION_KEY") != "" || len(must[[]appRecord](t)(loadRecords(h.paths))) != 0 {
		t.Error("something stayed")
	}
}
