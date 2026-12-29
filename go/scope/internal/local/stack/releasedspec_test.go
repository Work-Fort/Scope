// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"encoding/json"
	"os"
	"testing"
)

// releasedSpec is a spec as the released app wrote it.
type releasedSpec struct {
	Name, Image   string
	Entrypoint    []string
	Cmd           []string
	Env           [][2]string
	User          *string
	Mounts        []releasedMount
	Ports         []releasedPort
	Network       json.RawMessage
	CapDrop       []string `json:"cap_drop"`
	SecurityOpt   []string `json:"security_opt"`
	RestartPolicy *string  `json:"restart_policy"`
	ExtraHosts    []string `json:"extra_hosts"`
}

type releasedMount struct {
	Kind           MountKind
	Source, Target string
	ReadOnly       bool `json:"read_only"`
	SharedLabel    bool `json:"shared_label"`
}

type releasedPort struct {
	ContainerPort uint16 `json:"container_port"`
	HostIP        string `json:"host_ip"`
	HostPort      uint16 `json:"host_port"`
}

// TestCanonicalSpecIsTheReleasedOne: the bytes that are hashed are the very bytes of the
// released app before this one (in Rust), which wrote the file. internal/local compares
// what the two apps put into the specs.
func TestCanonicalSpecIsTheReleasedOne(t *testing.T) {
	data, err := os.ReadFile("testdata/released-specs.json")
	if err != nil {
		t.Fatal(err)
	}
	var samples map[string]struct{ Fingerprint, JSON string }
	if err := json.Unmarshal(data, &samples); err != nil || len(samples) == 0 {
		t.Fatal(len(samples), err)
	}
	for name, want := range samples {
		var r releasedSpec
		if err := json.Unmarshal([]byte(want.JSON), &r); err != nil {
			t.Fatal(name, err)
		}
		s := ContainerSpec{Name: r.Name, Image: r.Image, Entrypoint: r.Entrypoint, Cmd: r.Cmd,
			CapDrop: r.CapDrop, SecurityOpt: r.SecurityOpt, ExtraHosts: r.ExtraHosts}
		for _, e := range r.Env {
			s.Env = append(s.Env, EnvVar{e[0], e[1]})
		}
		for _, m := range r.Mounts {
			s.Mounts = append(s.Mounts, Mount(m))
		}
		for _, p := range r.Ports {
			s.Ports = append(s.Ports, PortPublish(p))
		}
		if r.User != nil {
			s.User = *r.User
		}
		if r.RestartPolicy != nil {
			s.RestartPolicy = *r.RestartPolicy
		}
		var named struct{ Named NetworkAttach }
		if string(r.Network) != `"Default"` {
			if err := json.Unmarshal(r.Network, &named); err != nil {
				t.Fatal(name, err)
			}
		}
		s.Network = named.Named
		if got := string(canonicalSpec(&s)); got != want.JSON {
			t.Errorf("%s:\n got %s\nwant %s", name, got, want.JSON)
		}
		if got := SpecFingerprint(&s); got != want.Fingerprint {
			t.Errorf("%s: %s, want %s", name, got, want.Fingerprint)
		}
	}
}
