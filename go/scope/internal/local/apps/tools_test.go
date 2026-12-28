// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"encoding/json"
	"reflect"
	"slices"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
	"github.com/Work-Fort/Scope/go/scope/internal/local/stack/stacktest"
)

// testManifest is not that of the build, so that a new release needs no change here.
func testManifest(toolsVolume string) *stack.Manifest {
	port := func(container, offset uint16) []stack.PortSpec {
		return []stack.PortSpec{{Name: "http", Container: container, HostOffset: offset}}
	}
	return &stack.Manifest{
		Services: []stack.ServiceSpec{
			{Name: "pylon", Ports: port(18000, 0)}, {Name: "hive", Ports: port(17000, 2)},
		},
		Adjutant: stack.AdjutantImages{ToolsUpdater: stack.ImageRef{Image: "ghcr.io/work-fort/adjutant-tools-updater:v1"}},
		Tools:    stack.ToolsSpec{Volume: toolsVolume, Mount: "/opt/workfort/tools", KeepVersions: 2},
	}
}

func jsonOf(t *testing.T, v any) string {
	t.Helper()
	return string(must[[]byte](t)(json.Marshal(v)))
}

func TestMapsFixedReasonsToActionableErrors(t *testing.T) {
	const file = `{"schema": 1, "started_at": "a", "finished_at": "b", "tools": [
		{"name": "claude", "state": "installed", "version": "2.1.348", "reason": null},
		{"name": "claude-agent-acp", "state": "failed", "version": null, "reason": "a certificate is not trusted; the company's certificates may be missing"},
		{"name": "agy", "state": "failed", "version": "1.0", "reason": "the proxy could not be reached or refused the connection"},
		{"name": "copilot", "state": "failed", "version": null, "reason": "exit code 3"},
		{"name": "sharkfin", "state": "skipped", "version": "0.69.1", "reason": "not selected in TOOLS_ENABLED"}]}`
	o := must[*ToolsOutcome](t)(interpretResult([]byte(file), knownTools))
	if o.OK || o.Interrupted || !o.NetworkProblem || len(o.Tools) != 4 {
		t.Fatalf("outcome %+v", o)
	}
	for i, want := range []string{
		`{"name":"claude","state":"installed","version":"2.1.348","ok":true}`,
		`{"name":"claude-agent-acp","state":"failed","version":null,"ok":false,"error":{"kind":"certificate_untrusted"},"recovery":"` + (&ToolError{Kind: toolCertUntrusted}).recovery() + `"}`,
		`{"name":"agy","state":"failed","version":"1.0","ok":false,"error":{"kind":"proxy_unreachable"},"recovery":"` + (&ToolError{Kind: toolProxyUnreachable}).recovery() + `"}`,
		`{"name":"copilot","state":"failed","version":null,"ok":false,"error":{"kind":"failed","reason":"exit code 3"},"recovery":"Try again. The tool log has the details."}`,
	} {
		if got := jsonOf(t, o.Tools[i]); got != want {
			t.Errorf("got  %s\nwant %s", got, want)
		}
	}
	for reason, kind := range map[string]string{
		"the proxy settings are missing or not valid":     toolProxyInvalid,
		"the extra certificates are missing or not valid": toolCertsInvalid,
	} {
		if e := toolErrorOf(reason); e.Kind != kind || !e.networkRelated() {
			t.Errorf("%s: %+v", reason, e)
		}
	}
}

func TestAnUnfinishedRunIsInterrupted(t *testing.T) {
	const file = `{"finished_at": null, "tools": [
		{"name": "claude", "state": "installed", "version": "2"}, {"name": "agy", "state": "running"}]}`
	o := must[*ToolsOutcome](t)(interpretResult([]byte(file), nil))
	if !o.Interrupted || o.OK || o.NetworkProblem || !o.Tools[0].OK || o.Tools[1].Error.Kind != toolInterrupted {
		t.Errorf("outcome %+v", o)
	}
}

func TestToolListsAreChecked(t *testing.T) {
	got := must[[]string](t)(normalizeTools([]string{"claude", " claude-agent-acp ", "", "claude"}))
	if !slices.Equal(got, toolsByKind["claude"]) {
		t.Error(got)
	}
	_, err := normalizeTools([]string{"rm -rf"})
	wantError(t, err, "unknown tool")
	_, err = normalizeTools(nil)
	wantError(t, err, "at least one")
}

func TestTheUpdaterIsHardenedAndOffTheWorkFortNetwork(t *testing.T) {
	net := stack.NetworkRuntime{
		Volume: "workfort-network",
		Env:    []stack.EnvVar{{Name: "ADJUTANT_PROXY_FILE", Value: "/run/workfort/network/proxy.env"}},
	}
	s := updaterSpec(testManifest("workfort-tools"), []string{"claude", "agy"}, net)
	if s.Network.Name != "" || !slices.Equal(s.CapDrop, []string{"NET_RAW", "NET_ADMIN"}) ||
		!slices.Equal(s.SecurityOpt, []string{"no-new-privileges"}) || len(s.Ports) != 0 {
		t.Errorf("spec %+v", s)
	}
	want := []stack.EnvVar{
		{Name: "TOOLS_ENABLED", Value: "claude,agy"}, {Name: "UPDATE_INTERVAL", Value: "0"},
		{Name: "TOOLS_KEEP_VERSIONS", Value: "2"}, {Name: "ADJUTANT_TOOLS_DIR", Value: "/opt/workfort/tools"}, net.Env[0],
	}
	if !slices.Equal(s.Env, want) {
		t.Errorf("env %v", s.Env)
	}
	mounts := []stack.Mount{
		stack.VolumeMount("workfort-tools", "/opt/workfort/tools", false),
		stack.VolumeMount("workfort-network", "/run/workfort/network", true),
	}
	if !slices.Equal(s.Mounts, mounts) {
		t.Errorf("mounts %v", s.Mounts)
	}
}

func engineWithResult(container string) *stacktest.Engine {
	e := stacktest.New()
	e.With(func(s *stacktest.State) {
		s.Files[stacktest.FileKey{Container: container, Path: "/opt/workfort/tools/" + ResultFile}] =
			[]byte(`{"finished_at": "b", "tools": [{"name": "agy", "state": "updated", "version": "1.2", "reason": null}]}`)
	})
	return e
}

func TestDownloadRunsOnceAndReadsTheResult(t *testing.T) {
	e := engineWithResult(UpdaterContainer)
	run := must[*ToolsRun](t)(DownloadTools(t.Context(), e, testManifest("tools-a"), []string{"agy"}, stack.NetworkRuntime{}))
	want := `{"exit_code":0,"outcome":{"ok":true,"interrupted":false,"finished_at":"b","tools":[{"name":"agy","state":"updated","version":"1.2","ok":true}],"network_problem":false},"log_tail":null}`
	if got := jsonOf(t, run); got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	prepare := e.Created(prepareContainer)
	if !slices.Equal(prepare.Entrypoint, []string{"chown", "-hR", "1000:1000", "/target"}) || prepare.User != "0:0" || prepare.Network.Name != "" {
		t.Errorf("prepare %+v", prepare)
	}
	e.With(func(s *stacktest.State) {
		if len(s.Containers) != 0 {
			t.Errorf("left behind: %v", s.Containers)
		}
	})
}

func TestAFailedDownloadHasTheEndOfTheLog(t *testing.T) {
	e := stacktest.New()
	e.With(func(s *stacktest.State) {
		s.ExitCodes[UpdaterContainer] = 3
		s.Logs[UpdaterContainer] = []string{"no space left"}
	})
	run := must[*ToolsRun](t)(DownloadTools(t.Context(), e, testManifest("tools-f"), []string{"agy"}, stack.NetworkRuntime{}))
	if got := jsonOf(t, run); got != `{"exit_code":3,"outcome":null,"log_tail":"no space left"}` {
		t.Error(got)
	}
}

func TestConcurrentUpdatersOnOneVolumeAreRefused(t *testing.T) {
	e := engineWithResult(UpdaterContainer)
	e.WaitGate = make(chan struct{})
	m := testManifest("tools-b")
	done := make(chan error)
	go func() {
		_, err := DownloadTools(t.Context(), e, m, []string{"agy"}, stack.NetworkRuntime{})
		done <- err
	}()
	// The send is received in the first wait: the first run is under way.
	e.WaitGate <- struct{}{}
	_, err := DownloadTools(t.Context(), e, m, []string{"agy"}, stack.NetworkRuntime{})
	wantError(t, err, "already being downloaded")
	close(e.WaitGate)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	release := must[func()](t)(holdVolume("tools-b"))
	release()
}

func TestAnUpdaterFromAnEarlierSessionBlocksANewOne(t *testing.T) {
	e := stacktest.New()
	stale := stack.NewContainerSpec(UpdaterContainer, "x")
	stale.Labels = stack.Labels(stack.LabelService, updaterService)
	if err := e.CreateContainer(t.Context(), &stale); err != nil {
		t.Fatal(err)
	}
	if err := e.StartContainer(t.Context(), UpdaterContainer); err != nil {
		t.Fatal(err)
	}
	_, err := DownloadTools(t.Context(), e, testManifest("tools-c"), []string{"agy"}, stack.NetworkRuntime{})
	wantError(t, err, "already being downloaded")
}

func TestToolsStatusNeverPullsOrStarts(t *testing.T) {
	m := testManifest("tools-d")
	e := engineWithResult(statusContainer)
	if got := jsonOf(t, must[*ToolsStatus](t)(ReadToolsStatus(t.Context(), e, m))); got != `{"running":false,"last":null}` {
		t.Errorf("without a volume: %s", got)
	}
	e.With(func(s *stacktest.State) {
		s.Volumes["tools-d"] = map[string]string{}
		// Only an earlier updater is there.
		s.ExtraImages["ghcr.io/work-fort/adjutant-tools-updater:v0"] = "sha256:old"
	})
	st := must[*ToolsStatus](t)(ReadToolsStatus(t.Context(), e, m))
	if st.Last == nil || !st.Last.OK {
		t.Errorf("status %+v", st)
	}
	spec := e.Created(statusContainer)
	if spec.Image != "sha256:old" || !spec.Mounts[0].ReadOnly {
		t.Errorf("spec %+v", spec)
	}
	want := []string{"remove " + statusContainer, "create " + statusContainer, "read_file " + statusContainer + " /opt/workfort/tools/" + ResultFile, "remove " + statusContainer}
	if got := e.Calls(); !reflect.DeepEqual(got, want) {
		t.Errorf("calls %v", got)
	}
}
