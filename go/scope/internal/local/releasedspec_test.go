// SPDX-License-Identifier: Apache-2.0

package local

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
)

// TestSpecsOfReleasedVersions builds the containers of testdata/released-specs.json, which the
// app before this one (in Rust) wrote. Their dev.workfort.spec labels must stay equal:
// otherwise an update of the app recreates the containers of Local WorkFort.
func TestSpecsOfReleasedVersions(t *testing.T) {
	data, err := os.ReadFile("stack/testdata/released-specs.json")
	if err != nil {
		t.Fatal(err)
	}
	var want map[string]struct{ Fingerprint, JSON string }
	if err := json.Unmarshal(data, &want); err != nil {
		t.Fatal(err)
	}
	m, seen := stack.Embedded(), 0
	compare := func(name string, spec *stack.ContainerSpec) {
		t.Helper()
		seen++
		if w, ok := want[name]; !ok || spec.Labels[stack.LabelSpec] != w.Fingerprint {
			t.Errorf("%s: %s, want %q of %s\nthis is %+v", name, spec.Labels[stack.LabelSpec], w.Fingerprint, w.JSON, *spec)
		}
	}
	for _, x := range []struct {
		setup  string
		base   uint16
		games  *gamePort
		socket string
		max    *uint32
		share  string
	}{
		{setup: "plain", base: 16180},
		{"full", 16200, &gamePort{16290, true}, "/run/user/1000/podman/podman.sock", ptr(uint32(2)), "/home/kaz/.config/com.workfort.app/keepers"},
		{"odd", 16180, &gamePort{443, false}, "//./pipe/docker_engine", ptr(uint32(0)), "C:\\Users\\Zoë \"x\" <&>\u2028\u007f\u0001\t\\share"},
	} {
		var keepers []keeperPlan
		if x.share != "" {
			for _, d := range keeperDefs {
				keepers = append(keepers, keeperPlan{d, x.share + "/" + d.name})
			}
		}
		for when, seed := range map[string]bool{"first": true, "later": false} {
			for _, name := range stack.Services {
				compare(x.setup+"/"+name+"/"+when, serviceSpec(m, name, hostPorts{x.base},
					serviceOptions{withSeed: seed, games: x.games, engineSocket: x.socket, maxWorkers: x.max, keepers: keepers}))
			}
		}
		for _, k := range keepers {
			compare(x.setup+"/"+k.def.name+"/direct", keeperSpec(m, k, stack.NetworkRuntime{}))
			compare(x.setup+"/"+k.def.name+"/proxy", keeperSpec(m, k, stack.NetworkRuntime{Volume: "workfort-keeper-network",
				Env: []stack.EnvVar{{Name: "ADJUTANT_PROXY_FILE", Value: "/x/proxy.env"}}}))
		}
	}
	if seen != len(want) {
		t.Errorf("compared %d of %d", seen, len(want))
	}
}
