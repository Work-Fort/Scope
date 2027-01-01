// SPDX-License-Identifier: Apache-2.0

package local

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
	"github.com/Work-Fort/Scope/go/scope/internal/local/stack/stacktest"
)

const (
	authKeeper  = "workfort-auth-keeper"
	loginKeeper = "workfort-login-keeper"
)

func (h *harness) switches(auth, login bool) *harness {
	m := h.o.manifest.Clone()
	m.Keepers = map[string]stack.KeeperSwitch{"auth-keeper": {Enabled: auth}, "login-keeper": {Enabled: login}}
	h.o.manifest = m
	return h
}

func (h *harness) shareDir(keeper string) string { return h.o.paths.KeeperShareDir(keeper) }

func (h *harness) uploadsTo(container string) (out []stacktest.Upload) {
	h.state(func(s *stacktest.State) {
		for _, u := range s.Uploads {
			if u.Container == container {
				out = append(out, u)
			}
		}
	})
	return
}

func exists(path string) bool { _, err := os.Lstat(path); return err == nil }

func forgetNothing() error { return nil }

func TestKeepersThatAreOffLeaveNoTrace(t *testing.T) {
	h := newHarness(t).switches(false, false).init()
	check := func() {
		t.Helper()
		equal(t, len(h.names(containers)), len(stack.Services))
		for _, v := range h.names(volumes) {
			if strings.Contains(v, "keeper") || v == "workfort-network" {
				t.Fatalf("there is a volume %s", v)
			}
		}
		h.state(func(s *stacktest.State) {
			equal(t, len(s.Uploads), 0)
			for _, c := range s.Created {
				for _, e := range c.Env {
					if strings.Contains(e.Name, "KEEPER") {
						t.Fatalf("%s hears of a keeper: %s", c.Name, e.Name)
					}
				}
			}
		})
		equal(t, exists(h.shareDir("auth-keeper")) || exists(h.shareDir("login-keeper")), false)
	}
	check()
	h.start()
	check()
	st, err := h.o.status(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	equal(t, st.Keepers, []KeeperStatus{
		{Name: "auth-keeper", Container: authKeeper, HasKey: true, Kinds: []string{}, State: "missing"},
		{Name: "login-keeper", Container: loginKeeper, HasKey: true, Kinds: []string{}, State: "missing"},
	})
}

func TestBothKeepers(t *testing.T) {
	h := newHarness(t).switches(true, true).init()
	auth, login := h.spec(authKeeper), h.spec(loginKeeper)
	equal(t, auth.Env, []stack.EnvVar{
		{Name: "ADJUTANT_RUNTIME", Value: "adjutant-native"}, {Name: "ADJUTANT_AUTH_KEEPER", Value: "true"},
		{Name: "ADJUTANT_AUTH_KEEPER_SHARE_DIR", Value: "/run/workfort-auth"}, {Name: "HIVE_URL", Value: "http://hive:17000"},
		{Name: "HIVE_TOKEN_FILE", Value: "/state/hive-token"}, {Name: "ADJUTANT_STATE_DIR", Value: "/state"},
	})
	equal(t, auth.Mounts, []stack.Mount{
		stack.SharedBindMount(h.shareDir("auth-keeper"), "/run/workfort-auth", false),
		stack.VolumeMount("workfort-auth-keeper-state", "/state", false),
	})
	equal(t, envOf(login, "ADJUTANT_RUNTIME"), "adjutant-acp")
	// claude is resolved once at start: it gets its full path. The tools are read-only.
	equal(t, envOf(login, "CLAUDE_CODE_EXECUTABLE"), "/opt/workfort/tools/bin/claude")
	equal(t, login.Mounts[2], stack.VolumeMount("workfort-tools", "/opt/workfort/tools", true))
	for name, c := range map[string]stack.ContainerSpec{"auth-keeper": auth, "login-keeper": login} {
		equal(t, c.Image, "ghcr.io/work-fort/adjutant:v0.117.2")
		equal(t, c.Labels[stack.LabelVersion], "v0.117.2")
		equal(t, c.Labels[stack.LabelService], name)
		equal(t, c.Network, stack.NetworkAttach{Name: "workfort-local", Aliases: []string{name}})
		equal(t, c.CapDrop, []string{"NET_RAW", "NET_ADMIN"})
		equal(t, c.SecurityOpt, []string{"no-new-privileges"})
		equal(t, len(c.Ports), 0)
		// The key is stored after Hive is up, before the keeper's first start.
		inOrderOf(t, h.engine.Calls(), "start workfort-hive", "create "+c.Name, "upload "+c.Name+" /state", "start "+c.Name)
	}
	for container, key := range map[string]string{authKeeper: authKeeperKey, loginKeeper: loginKeeperKey} {
		up := h.uploadsTo(container)
		equal(t, len(up), 1)
		equal(t, up[0].Dir, "/state")
		f := up[0].File
		equal(t, string(f.Data), key)
		equal(t, fmt.Sprintf("%s %o %d %d", f.Name, f.Mode, f.UID, f.GID), "hive-token 600 1000 1000")
	}
	hive, flow := h.spec("workfort-hive"), h.spec("workfort-flow")
	equal(t, envOf(hive, "HIVE_DEFAULT_KEEPER"), "auth-keeper")
	equal(t, envOf(hive, "HIVE_DEFAULT_LOGIN_KEEPER"), "login-keeper")
	equal(t, envOf(flow, "FLOW_LOCAL_AUTH_KEEPER_DIR"), h.shareDir("auth-keeper"))
	equal(t, envOf(flow, "FLOW_LOCAL_LOGIN_KEEPER_DIR"), h.shareDir("login-keeper"))
	if runtime.GOOS != "windows" {
		md, err := os.Stat(h.shareDir("auth-keeper"))
		check(t, err)
		equal(t, md.Mode().Perm(), os.FileMode(0o700))
	}

	// Keepers are updated with the services, and are no agent workers.
	u := h.inspect()
	equal(t, u.Pending, false)
	equal(t, len(u.ActiveWorkers), 0)
	equal(t, u.component("login-keeper").Label, "Login keeper")
	// People see the services' display names, never their IDs or code names.
	for id, label := range map[string]string{"pylon": "Gateway", "sharkfin": "Chat", "hive": "Teams", "flow": "Workflows", "combine": "Assets"} {
		equal(t, u.component(id).Label, label)
	}

	// Switching one off removes its container only.
	h.switches(true, false)
	h.start()
	equal(t, h.running(authKeeper), true)
	noneWith(t, h.names(containers), loginKeeper)
	contains(t, h.names(volumes), "workfort-login-keeper-state")
	equal(t, envOf(h.spec("workfort-hive"), "HIVE_DEFAULT_LOGIN_KEEPER"), "(none)")
}

func TestKeeperLife(t *testing.T) {
	h := newHarness(t).switches(true, true).init()
	for _, c := range h.callsOf(h.start) {
		if strings.Contains(c, "keeper") {
			t.Fatalf("a running keeper was touched: %s", c)
		}
	}
	calls := h.callsOf(func() { check(t, h.o.stop(t.Context())) })
	inOrderOf(t, calls, "stop "+loginKeeper, "stop workfort-hive")
	// Started again, not made again, and with its key stored again before.
	calls = h.callsOf(h.start)
	inOrderOf(t, calls, "upload "+authKeeper+" /state", "start "+authKeeper)
	noneWith(t, calls, "create "+authKeeper)

	// A new version: only the keeper that runs it.
	h.setImage("adjutant-acp", "ghcr.io/work-fort/adjutant:v0.117.3")
	equal(t, h.pending(), []string{"flow", "login-keeper", "adjutant-acp"})
	out := h.apply(false)
	contains(t, out.Updated, "login-keeper")
	equal(t, slices.Contains(out.Updated, "auth-keeper"), false)
	equal(t, out.Warnings, []string{})
	equal(t, h.spec(loginKeeper).Image, "ghcr.io/work-fort/adjutant:v0.117.3")
	noneWith(t, h.engine.Calls(), "remove_volume workfort-login-keeper-state", "remove_volume workfort-auth-keeper-state")

	check(t, os.WriteFile(filepath.Join(h.shareDir("login-keeper"), "credentials"), []byte("t"), 0o600))
	check(t, h.o.reset(t.Context(), true, forgetNothing))
	equal(t, h.names(containers), nil)
	equal(t, h.names(volumes), nil)
	equal(t, exists(h.shareDir("auth-keeper")) || exists(h.shareDir("login-keeper")), false)
}

func TestAnInstallWithoutKeysGetsNoKeeper(t *testing.T) {
	h := newHarness(t).init()
	check(t, h.o.secrets.Delete(stack.KeeperKeyName("auth-keeper")))
	h.switches(true, false)
	h.start()
	noneWith(t, h.names(containers), authKeeper)
	equal(t, envOf(h.spec("workfort-hive"), "HIVE_DEFAULT_KEEPER"), "(none)")
	equal(t, exists(h.shareDir("auth-keeper")), false)
	if e := h.errorsSeen(); len(e) != 1 || !strings.Contains(e[0], "no key") {
		t.Fatalf("%q", e)
	}
	if h.inspect().component("auth-keeper") != nil {
		t.Fatal("the update check speaks of a keeper that can't run")
	}
}

func TestAKeeperThatFailsStopsNothingAndShowsNoKey(t *testing.T) {
	h := newHarness(t).switches(true, true)
	h.state(func(s *stacktest.State) { s.StartFailures[authKeeper] = "denied " + authKeeperKey })
	h.init()
	h.start()
	for _, name := range stack.Services {
		equal(t, h.running(containerName(name)), true)
	}
	equal(t, h.running(loginKeeper), true)
	if e := strings.Join(h.errorsSeen(), "\n"); !strings.Contains(e, "auth-keeper did not start: denied [redacted]") {
		t.Fatal(e)
	}
	st, err := h.o.status(t.Context())
	check(t, err)
	h.state(func(s *stacktest.State) {
		seen, err := json.Marshal([]any{h.events, st, s.Created, s.Calls, s.Volumes, s.Networks})
		check(t, err)
		for _, key := range []string{authKeeperKey, loginKeeperKey} {
			if strings.Contains(string(seen)+fmt.Sprintf("%+v", s.Uploads), key[4:]) {
				t.Fatal("a key is shown")
			}
		}
	})
	h.setImage("hive", "ghcr.io/work-fort/hive:v0.118.0")
	equal(t, h.apply(false).Warnings, []string{"The sign-in keeper auth-keeper could not be updated"})
}

func TestAKeeperNeverStartsWithoutItsKey(t *testing.T) {
	h := newHarness(t).switches(true, false)
	h.state(func(s *stacktest.State) { s.UploadFailures[authKeeper] = "disk full" })
	h.init()
	// The new container must not stay: the next run would only start it.
	noneWith(t, h.names(containers), authKeeper)
	noneWith(t, h.engine.Calls(), "start "+authKeeper)
	h.state(func(s *stacktest.State) { clear(s.UploadFailures) })
	h.start()
	equal(t, h.running(authKeeper), true)

	// A stopped one stays, but isn't started.
	check(t, h.o.stop(t.Context()))
	h.state(func(s *stacktest.State) { s.UploadFailures[authKeeper] = "disk full" })
	noneWith(t, h.callsOf(h.start), "start "+authKeeper)
	contains(t, h.names(containers), authKeeper)
}

func TestSavedNetworkSettingsReachTheKeeper(t *testing.T) {
	h := newHarness(t).switches(true, true)
	h.init()
	check(t, h.engine.StopContainer(t.Context(), loginKeeper))
	proxy := stack.NetworkConfig{
		HTTPProxy: ptr("http://proxy.example:3128"), ProxyUsername: ptr("kaz"), ProxyPassword: ptr("p4ssw0rd"),
	}
	check(t, stack.SaveNetworkConfig(h.o.secrets, proxy))
	var got []keeperResult
	calls := h.callsOf(func() { got = h.o.recreateKeepersForNetwork(t.Context()) })
	// The one that was stopped is made at the next start.
	equal(t, got, []keeperResult{{"auth-keeper", keeperCreated}, {"login-keeper", keeperRemoved}})
	noneWith(t, calls, "remove_volume workfort-auth-keeper-state")
	spec := h.spec(authKeeper)
	equal(t, envOf(spec, "ADJUTANT_PROXY_FILE"), "/run/workfort/network/proxy.env")
	// Its own volume: the shared one can stay replaceable while the keeper runs.
	if !slices.Contains(spec.Mounts, stack.VolumeMount("workfort-auth-keeper-network", stack.NetworkDir, true)) {
		t.Fatalf("%+v", spec.Mounts)
	}
	if strings.Contains(fmt.Sprintf("%+v", spec), "p4ssw0rd") {
		t.Fatal("the password is in the container's settings")
	}
	up := h.uploadsTo("workfort-auth-keeper-network-writer")
	if len(up) != 1 || !strings.Contains(string(up[0].File.Data), "p4ssw0rd") {
		t.Fatal("the proxy file has no password")
	}
	equal(t, h.inspect().component("auth-keeper").Pending, false)

	check(t, stack.SaveNetworkConfig(h.o.secrets, stack.NetworkConfig{}))
	h.start()
	equal(t, envOf(h.spec(authKeeper), "ADJUTANT_PROXY_FILE"), "(none)")
	noneWith(t, h.names(volumes), "workfort-auth-keeper-network")
	equal(t, h.running(loginKeeper), true)
}

func TestShareFolderGoesToTheKeepersUser(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("only Linux hosts need it")
	}
	h := newHarness(t).switches(true, false)
	h.init()
	calls := h.engine.Calls()
	if slices.Index(calls, "create "+keeperPrepareContainer) > slices.Index(calls, "create "+authKeeper) {
		t.Fatal("too late")
	}
	spec := h.engine.Created(keeperPrepareContainer)
	equal(t, spec.Entrypoint, []string{"chown", "1000:1000", "/target"})
	equal(t, spec.User, "0:0")
	equal(t, spec.Mounts, []stack.Mount{stack.SharedBindMount(h.shareDir("auth-keeper"), "/target", false)})
	noneWith(t, h.names(containers), keeperPrepareContainer)

	// A failure is readable, and no keeper is made.
	h = newHarness(t).switches(true, false)
	h.state(func(s *stacktest.State) { s.ExitCodes[keeperPrepareContainer] = 1 })
	h.init()
	equal(t, h.errorsSeen(), []string{"auth-keeper's folder: giving the folder to the keeper failed (1) (auth-keeper)"})
	noneWith(t, h.names(containers), authKeeper)

	// A reset empties it from a container first.
	h = newHarness(t).switches(true, false)
	h.init()
	check(t, h.o.reset(t.Context(), true, forgetNothing))
	equal(t, h.engine.Created(keeperPrepareContainer).Entrypoint, []string{"find", "/target", "-mindepth", "1", "-delete"})
}

func TestShareFolderIsNeverALink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("links need a privilege there")
	}
	outside, dir := t.TempDir(), t.TempDir()
	precious := filepath.Join(outside, "precious")
	check(t, os.WriteFile(precious, []byte("keep"), 0o600))

	link := filepath.Join(dir, "link")
	check(t, os.Symlink(outside, link))
	fails(t, prepareShareDir(link), "symbolic link")
	fails(t, prepareShareDir(precious), "not a folder")
	folder := filepath.Join(dir, "a", "login-keeper")
	check(t, prepareShareDir(folder)) // with its parents
	check(t, os.Chmod(folder, 0o755))
	check(t, prepareShareDir(folder))
	md, err := os.Stat(folder)
	check(t, err)
	equal(t, md.Mode().Perm(), os.FileMode(0o700))

	// Neither a link in its place nor one inside it is followed.
	check(t, os.Symlink(outside, filepath.Join(folder, "link")))
	check(t, removeShareDir(folder))
	check(t, removeShareDir(link))
	check(t, removeShareDir(link))
	equal(t, exists(folder) || exists(link), false)
	equal(t, exists(precious), true)

	// An emptied folder of another user can be deleted, but not opened.
	closed := filepath.Join(dir, "auth-keeper")
	check(t, os.Mkdir(closed, 0))
	check(t, removeShareDir(closed))
}
