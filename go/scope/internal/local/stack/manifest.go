// SPDX-License-Identifier: Apache-2.0

package stack

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
)

// manifestJSON is a copy of src-tauri/local-stack.json (go:embed can't reach
// it); a test compares the two.
//
//go:embed local-stack.json
var manifestJSON []byte

const (
	manifestSchema = "workfort.local-stack/v1"
	ChannelSchema  = "workfort.local-stack-channel/v1"
	// KeepersEnv switches sign-in keepers on for testing
	// (`auth-keeper,login-keeper`). Read when the app starts. Not for users.
	KeepersEnv = "WORKFORT_LOCAL_KEEPERS"
)

// Manifest pins the images that an app release runs. An image with a digest is
// pulled and run by digest (`<repo>@sha256:...`), so a tag that moves can't
// change what a release runs.
type Manifest struct {
	Schema    string         `json:"schema"`
	PortBlock PortBlockSpec  `json:"port_block"`
	Services  []ServiceSpec  `json:"services"`
	Adjutant  AdjutantImages `json:"adjutant"`
	Tools     ToolsSpec      `json:"tools"`
	// Keepers has one switch per sign-in keeper. A keeper without an entry, or
	// with `enabled: false`, is off.
	Keepers map[string]KeeperSwitch `json:"keepers"`
	// UpdateChannel is the HTTPS URL of an optional update channel: newer
	// compatible digest-pinned images. nil keeps the pinned versions.
	UpdateChannel *string `json:"update_channel"`
}

type PortBlockSpec struct {
	// FirstBase is the first port of the default block.
	FirstBase uint16 `json:"first_base"`
	// Size is the ports per block; candidate blocks start at FirstBase + n*Size.
	Size uint16 `json:"size"`
	// Reserved ports are in no block (16199 is the OIDC loopback callback).
	Reserved []uint16 `json:"reserved"`
	// MaxCandidates is how many candidate blocks preflight tries.
	MaxCandidates uint16 `json:"max_candidates"`
}

type ImageRef struct {
	Image  string  `json:"image"`
	Digest *string `json:"digest"`
}

// Reference is what to pull and run: pinned by digest when there is one.
func (r ImageRef) Reference() string { return pinned(r.Image, r.Digest) }

func pinned(image string, digest *string) string {
	if d := trimmed(digest); d != "" {
		// `repo:tag@sha256:…` is valid, but drop the tag so only the digest decides.
		return withoutTag(image) + "@" + d
	}
	return image
}

// trimmed is the text of an optional setting; "" when it is absent or blank.
func trimmed(s *string) string {
	if s == nil {
		return ""
	}
	return strings.TrimSpace(*s)
}

type PortSpec struct {
	Name       string `json:"name"`
	Container  uint16 `json:"container"`
	HostOffset uint16 `json:"host_offset"`
}

type ServiceSpec struct {
	Name   string  `json:"name"`
	Image  string  `json:"image"`
	Digest *string `json:"digest"`
	// Owner is the `<uid>:<gid>` the service image runs as (`local-init --owner`).
	Owner      string     `json:"owner"`
	Ports      []PortSpec `json:"ports"`
	HealthPath string     `json:"health_path"`
	// PeerPath is the API prefix Flow uses for the uniform `/v1/api-keys` client
	// (peers only; "" is a prefix too).
	PeerPath *string `json:"peer_path"`
	// WorkerScopes are the scopes of the worker keys Flow mints on this peer.
	WorkerScopes []string `json:"worker_scopes"`
}

func (s *ServiceSpec) Reference() string { return pinned(s.Image, s.Digest) }

// Port is nil when the service has no port called name.
func (s *ServiceSpec) Port(name string) *PortSpec {
	for i := range s.Ports {
		if s.Ports[i].Name == name {
			return &s.Ports[i]
		}
	}
	return nil
}

// HTTP is the main port.
func (s *ServiceSpec) HTTP() PortSpec {
	if p := s.Port("http"); p != nil {
		return *p
	}
	return s.Ports[0]
}

type AdjutantImages struct {
	// Native runs agents and workers with an API key, and the auth keeper. Like
	// ACP this is `ghcr.io/work-fort/adjutant`, which holds both runtimes: it
	// starts the one that the environment names (`ADJUTANT_RUNTIME`,
	// `ADJUTANT_ACP_MODE`), else `adjutant-native`, and hands over to the other
	// one when the agent's or worker's profile names that.
	Native ImageRef `json:"native"`
	// ACP runs agents and workers with a sign-in, and the login keeper.
	ACP          ImageRef `json:"acp"`
	ToolsUpdater ImageRef `json:"tools_updater"`
}

// KeeperSwitch says whether a sign-in keeper runs in this release.
type KeeperSwitch struct {
	Enabled bool `json:"enabled"`
	// Kinds are Hive's account kinds that the pinned Adjutant image signs in. The
	// wizard offers GitHub Copilot only when `github-copilot` is listed, so list
	// a kind only when the pinned image serves it.
	Kinds []string `json:"kinds,omitempty"`
}

type ToolsSpec struct {
	Volume       string `json:"volume"`
	Mount        string `json:"mount"`
	KeepVersions uint32 `json:"keep_versions"`
}

// FormerRepos are repositories that earlier releases took a component's image
// from. An update still finds, and removes, what they left on the engine.
func FormerRepos(id string) []string {
	switch id {
	case "adjutant-acp", "adjutant-native":
		return []string{"ghcr.io/work-fort/" + id}
	}
	return nil
}

// ParseManifest reads and checks a manifest.
func ParseManifest(data []byte) (*Manifest, error) {
	var m Manifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("invalid local-stack.json: %w", err)
	}
	if err := m.validate(); err != nil {
		return nil, err
	}
	return &m, nil
}

func (m *Manifest) validate() error {
	if m.Schema != manifestSchema {
		return fmt.Errorf("unsupported stack manifest schema %s", m.Schema)
	}
	pins := []ImageRef{m.Adjutant.ACP, m.Adjutant.Native, m.Adjutant.ToolsUpdater}
	for _, s := range m.Services {
		pins = append(pins, ImageRef{s.Image, s.Digest})
	}
	for _, p := range pins {
		if p.Image == "" {
			return errors.New("local-stack.json: an image has no name")
		}
		if trimmed(p.Digest) != "" && !sha256Digest.MatchString(*p.Digest) {
			return fmt.Errorf("%s: digest %s is not sha256:<64 hex>", p.Image, *p.Digest)
		}
	}
	for _, name := range slices.Sorted(maps.Keys(m.Keepers)) {
		if !slices.Contains(Keepers, name) {
			return fmt.Errorf("local-stack.json: unknown keeper %s", name)
		}
	}
	for _, required := range Services {
		svc := m.Service(required)
		if svc == nil {
			return fmt.Errorf("local-stack.json is missing service %s", required)
		}
		if len(svc.Ports) == 0 {
			return fmt.Errorf("service %s has no ports", required)
		}
		for _, p := range svc.Ports {
			if p.HostOffset >= m.PortBlock.Size {
				return fmt.Errorf("%s port %s is outside the block", required, p.Name)
			}
		}
		if _, _, err := ParseOwner(svc.Owner); err != nil {
			return err
		}
	}
	return nil
}

// KeeperEnabled says whether the switch of keeper name is on (default off).
func (m *Manifest) KeeperEnabled(name string) bool { return m.Keepers[name].Enabled }

// Service is nil when the manifest has none called name. It points into m.
func (m *Manifest) Service(name string) *ServiceSpec {
	for i := range m.Services {
		if m.Services[i].Name == name {
			return &m.Services[i]
		}
	}
	return nil
}

// ComponentImage is the image of an update component (`pylon`, …,
// `adjutant-acp`, `adjutant-native`, `adjutant-tools-updater`).
func (m *Manifest) ComponentImage(id string) (ImageRef, bool) {
	switch id {
	case "adjutant-acp":
		return m.Adjutant.ACP, true
	case "adjutant-native":
		return m.Adjutant.Native, true
	case "adjutant-tools-updater":
		return m.Adjutant.ToolsUpdater, true
	}
	if s := m.Service(id); s != nil {
		return ImageRef{s.Image, s.Digest}, true
	}
	return ImageRef{}, false
}

// SetComponentImage ignores an unknown component.
func (m *Manifest) SetComponentImage(id string, r ImageRef) {
	switch id {
	case "adjutant-acp":
		m.Adjutant.ACP = r
	case "adjutant-native":
		m.Adjutant.Native = r
	case "adjutant-tools-updater":
		m.Adjutant.ToolsUpdater = r
	default:
		if s := m.Service(id); s != nil {
			s.Image, s.Digest = r.Image, r.Digest
		}
	}
}

// Clone shares nothing that the setters change.
func (m *Manifest) Clone() *Manifest {
	c := *m
	c.PortBlock.Reserved = slices.Clone(m.PortBlock.Reserved)
	c.Services = slices.Clone(m.Services)
	c.Keepers = maps.Clone(m.Keepers)
	return &c
}

// WithChannel is this manifest with the compatible entries of channel applied,
// and the sorted IDs of the components it changed. See CompatibleUpdate.
func (m *Manifest) WithChannel(channel *ChannelManifest) (*Manifest, []string) {
	out, applied := m.Clone(), []string{}
	if channel.Schema != ChannelSchema {
		return out, applied
	}
	for _, id := range slices.Sorted(maps.Keys(channel.Images)) {
		have, ok := m.ComponentImage(id)
		if ok && CompatibleUpdate(have, channel.Images[id]) {
			out.SetComponentImage(id, channel.Images[id])
			applied = append(applied, id)
		}
	}
	return out, applied
}

// AllImages is every image the stack runs (services first, then Adjutant).
func (m *Manifest) AllImages() []string {
	var v []string
	for i := range m.Services {
		v = append(v, m.Services[i].Reference())
	}
	return append(v, m.Adjutant.ACP.Reference(), m.Adjutant.Native.Reference(), m.Adjutant.ToolsUpdater.Reference())
}

// ChannelManifest is an update channel document: newer images by component ID.
type ChannelManifest struct {
	Schema string              `json:"schema"`
	Images map[string]ImageRef `json:"images"`
}

var sha256Digest = regexp.MustCompile(`^sha256:[0-9a-fA-F]{64}$`)

// CompatibleUpdate says whether a channel image may replace a pinned one: only
// when it is of the same repository, pinned by a sha256 digest, and a release of
// the same major.minor line that is newer than the pinned one (or the same
// version when this build pins no digest for it).
func CompatibleUpdate(pinned, candidate ImageRef) bool {
	if candidate.Digest == nil || !sha256Digest.MatchString(*candidate.Digest) ||
		ImageRepo(pinned.Image) != ImageRepo(candidate.Image) {
		return false
	}
	have, ok1 := ParseVersion(ImageVersion(pinned.Image))
	want, ok2 := ParseVersion(ImageVersion(candidate.Image))
	if !ok1 || !ok2 || have.Major != want.Major || have.Minor != want.Minor {
		return false
	}
	c := want.Compare(have)
	return c > 0 || c == 0 && trimmed(pinned.Digest) == ""
}

// Version is the semantic version of an image tag.
type Version struct {
	Major, Minor, Patch uint64
	Pre                 string
}

var semverTag = regexp.MustCompile(`^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?$`)

// ParseVersion reads `v1.2.3`, `1.2.3` or `v1.2.3-rc.1`. Image tags can't have
// build metadata.
func ParseVersion(tag string) (Version, bool) {
	p := semverTag.FindStringSubmatch(tag)
	if p == nil {
		return Version{}, false
	}
	var n [3]uint64
	for i := range n {
		var err error
		if n[i], err = strconv.ParseUint(p[i+1], 10, 64); err != nil {
			return Version{}, false
		}
	}
	return Version{n[0], n[1], n[2], p[4]}, true
}

// Compare is -1, 0 or 1 by the precedence rules of semver.org.
func (v Version) Compare(o Version) int {
	if c := slices.Compare([]uint64{v.Major, v.Minor, v.Patch}, []uint64{o.Major, o.Minor, o.Patch}); c != 0 {
		return c
	}
	switch {
	case v.Pre == o.Pre:
		return 0
	case v.Pre == "":
		return 1
	case o.Pre == "":
		return -1
	}
	return slices.CompareFunc(strings.Split(v.Pre, "."), strings.Split(o.Pre, "."), func(a, b string) int {
		an, bn := strings.Trim(a, "0123456789") == "", strings.Trim(b, "0123456789") == ""
		switch {
		case an && bn && len(a) != len(b):
			return len(a) - len(b)
		case an != bn && an:
			return -1
		case an != bn:
			return 1
		}
		return strings.Compare(a, b)
	})
}

// KeeperOverride is what WithKeepersOn did.
type KeeperOverride struct {
	// SwitchedOn are keepers that are on now because the list named them.
	SwitchedOn []string
	// Unknown are names in the list that are no keeper.
	Unknown []string
}

// WithKeepersOn switches on the keepers in list (comma-separated, spaces around
// names are ignored). It never switches one off.
func (m *Manifest) WithKeepersOn(list string) (*Manifest, KeeperOverride) {
	out := m.Clone()
	var report KeeperOverride
	add := func(to *[]string, name string) {
		if !slices.Contains(*to, name) {
			*to = append(*to, name)
		}
	}
	for name := range strings.SplitSeq(list, ",") {
		name = strings.TrimSpace(name)
		switch {
		case name == "":
		case !slices.Contains(Keepers, name):
			add(&report.Unknown, name)
		default:
			add(&report.SwitchedOn, name)
			if out.Keepers == nil {
				out.Keepers = map[string]KeeperSwitch{}
			}
			k := out.Keepers[name]
			k.Enabled = true
			out.Keepers[name] = k
		}
	}
	return out, report
}

// fromEnvironment is base with KeepersEnv applied, and logs what it did.
func fromEnvironment(base *Manifest, list string) *Manifest {
	m, report := base.WithKeepersOn(list)
	for _, u := range report.Unknown {
		slog.Warn(KeepersEnv+": unknown keeper ignored", "keeper", u)
	}
	if len(report.SwitchedOn) > 0 {
		slog.Info(KeepersEnv+": switched on for testing; an install without keys still gets none",
			"keepers", strings.Join(report.SwitchedOn, ", "))
	}
	return m
}

var embedded = sync.OnceValue(func() *Manifest {
	base, err := ParseManifest(manifestJSON)
	if err != nil {
		panic(err) // a broken build; the tests parse the same bytes
	}
	return fromEnvironment(base, os.Getenv(KeepersEnv))
})

// Embedded is the manifest of this build with the testing switch KeepersEnv
// applied, read once. Everybody gets the same one: Clone it before a change.
func Embedded() *Manifest { return embedded() }
