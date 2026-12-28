// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strings"
	"unicode/utf8"
)

// ErrorKind says which of the engine's answers the callers tell apart.
type ErrorKind int

const (
	KindOther ErrorKind = iota
	KindNotFound
	KindConflict
)

// EngineError is what every Engine method fails with.
type EngineError struct {
	Kind    ErrorKind
	Message string
}

func (e *EngineError) Error() string {
	switch e.Kind {
	case KindNotFound:
		return "not found: " + e.Message
	case KindConflict:
		return "conflict: " + e.Message
	}
	return e.Message
}

func NotFound(msg string) error { return &EngineError{KindNotFound, msg} }
func Conflict(msg string) error { return &EngineError{KindConflict, msg} }

// Failed is every other failure.
func Failed(msg string) error { return &EngineError{KindOther, msg} }

func IsNotFound(err error) bool { return isKind(err, KindNotFound) }
func IsConflict(err error) bool { return isKind(err, KindConflict) }

func isKind(err error, k ErrorKind) bool {
	var e *EngineError
	return errors.As(err, &e) && e.Kind == k
}

// EngineInfo is what the engine reports about itself.
type EngineInfo struct {
	// Flavor is "docker" or "podman".
	Flavor     string `json:"flavor"`
	Version    string `json:"version"`
	APIVersion string `json:"api_version"`
	OS         string `json:"os"`
	// Arch is "amd64" or "arm64" (normalized).
	Arch string `json:"arch"`
	// MemTotal is the memory available to containers, in bytes.
	MemTotal uint64 `json:"mem_total"`
	CPUs     uint32 `json:"cpus"`
}

// MountKind is spelled as the Rust app writes it into the fingerprint.
type MountKind string

const (
	MountVolume MountKind = "Volume"
	MountBind   MountKind = "Bind"
)

type Mount struct {
	Kind     MountKind
	Source   string
	Target   string
	ReadOnly bool
	// SharedLabel (bind mounts only) labels the folder so that containers can
	// share it on SELinux hosts (`:z`). Left out of the fingerprint while false.
	SharedLabel bool
}

func VolumeMount(source, target string, readOnly bool) Mount {
	return Mount{Kind: MountVolume, Source: source, Target: target, ReadOnly: readOnly}
}

func BindMount(source, target string, readOnly bool) Mount {
	return Mount{Kind: MountBind, Source: source, Target: target, ReadOnly: readOnly}
}

// SharedBindMount is a bind mount that several containers share.
func SharedBindMount(source, target string, readOnly bool) Mount {
	m := BindMount(source, target, readOnly)
	m.SharedLabel = true
	return m
}

type PortPublish struct {
	ContainerPort uint16
	HostIP        string
	HostPort      uint16
}

// NetworkAttach is a named network with aliases on it. The zero value is the
// engine's default network (internet access, no WorkFort services).
type NetworkAttach struct {
	Name    string
	Aliases []string
}

type EnvVar struct{ Name, Value string }

type ContainerSpec struct {
	Name  string
	Image string
	// Entrypoint nil keeps the image's own.
	Entrypoint []string
	Cmd        []string
	Env        []EnvVar
	// User "" keeps the image's own.
	User        string
	Labels      map[string]string
	Mounts      []Mount
	Ports       []PortPublish
	Network     NetworkAttach
	CapDrop     []string
	SecurityOpt []string
	// RestartPolicy is "unless-stopped" for services, "" for one-shot containers.
	RestartPolicy string
	// ExtraHosts are host names mapped to the host gateway (`host-gateway`).
	ExtraHosts []string
}

func NewContainerSpec(name, image string) ContainerSpec {
	return ContainerSpec{Name: name, Image: image, Labels: map[string]string{}}
}

// EnvValue is the first value of variable name.
func (s *ContainerSpec) EnvValue(name string) (string, bool) {
	for _, e := range s.Env {
		if e.Name == name {
			return e.Value, true
		}
	}
	return "", false
}

func (s ContainerSpec) Clone() ContainerSpec {
	s.Entrypoint = slices.Clone(s.Entrypoint)
	s.Cmd = slices.Clone(s.Cmd)
	s.Env = slices.Clone(s.Env)
	s.Labels = maps.Clone(s.Labels)
	s.Mounts = slices.Clone(s.Mounts)
	s.Ports = slices.Clone(s.Ports)
	s.Network.Aliases = slices.Clone(s.Network.Aliases)
	s.CapDrop = slices.Clone(s.CapDrop)
	s.SecurityOpt = slices.Clone(s.SecurityOpt)
	s.ExtraHosts = slices.Clone(s.ExtraHosts)
	return s
}

// SpecFingerprint is a stable fingerprint of everything in spec but its labels
// (FNV-1a, 64 bit; change detection only, not a security boundary). The Rust app
// compares the same label, so it hashes the very bytes serde_json writes there:
// another spelling would recreate every container when a user changes apps.
func SpecFingerprint(spec *ContainerSpec) string {
	h := uint64(0xcbf29ce484222325)
	for _, b := range canonicalSpec(spec) {
		h = (h ^ uint64(b)) * 0x100000001b3
	}
	return fmt.Sprintf("%016x", h)
}

func canonicalSpec(s *ContainerSpec) []byte {
	var b strings.Builder
	list := func(v []string) {
		b.WriteByte('[')
		for i, e := range v {
			if i > 0 {
				b.WriteByte(',')
			}
			rustString(&b, e)
		}
		b.WriteByte(']')
	}
	optional := func(v string) {
		if v == "" {
			b.WriteString("null")
		} else {
			rustString(&b, v)
		}
	}
	comma := func(i int) {
		if i > 0 {
			b.WriteByte(',')
		}
	}
	b.WriteString(`{"name":`)
	rustString(&b, s.Name)
	b.WriteString(`,"image":`)
	rustString(&b, s.Image)
	b.WriteString(`,"entrypoint":`)
	if s.Entrypoint == nil {
		b.WriteString("null")
	} else {
		list(s.Entrypoint)
	}
	b.WriteString(`,"cmd":`)
	list(s.Cmd)
	b.WriteString(`,"env":[`)
	for i, e := range s.Env {
		comma(i)
		list([]string{e.Name, e.Value})
	}
	b.WriteString(`],"user":`)
	optional(s.User)
	b.WriteString(`,"labels":{},"mounts":[`)
	for i, m := range s.Mounts {
		comma(i)
		b.WriteString(`{"kind":`)
		rustString(&b, string(m.Kind))
		b.WriteString(`,"source":`)
		rustString(&b, m.Source)
		b.WriteString(`,"target":`)
		rustString(&b, m.Target)
		fmt.Fprintf(&b, `,"read_only":%t`, m.ReadOnly)
		if m.SharedLabel {
			b.WriteString(`,"shared_label":true`)
		}
		b.WriteByte('}')
	}
	b.WriteString(`],"ports":[`)
	for i, p := range s.Ports {
		comma(i)
		fmt.Fprintf(&b, `{"container_port":%d,"host_ip":`, p.ContainerPort)
		rustString(&b, p.HostIP)
		fmt.Fprintf(&b, `,"host_port":%d}`, p.HostPort)
	}
	b.WriteString(`],"network":`)
	if s.Network.Name == "" {
		b.WriteString(`"Default"`)
	} else {
		b.WriteString(`{"Named":{"name":`)
		rustString(&b, s.Network.Name)
		b.WriteString(`,"aliases":`)
		list(s.Network.Aliases)
		b.WriteString(`}}`)
	}
	b.WriteString(`,"cap_drop":`)
	list(s.CapDrop)
	b.WriteString(`,"security_opt":`)
	list(s.SecurityOpt)
	b.WriteString(`,"restart_policy":`)
	optional(s.RestartPolicy)
	b.WriteString(`,"extra_hosts":`)
	list(s.ExtraHosts)
	b.WriteByte('}')
	return []byte(b.String())
}

// rustString writes s as serde_json does: encoding/json also escapes <, >, &,
// U+2028 and U+2029.
func rustString(b *strings.Builder, s string) {
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		default:
			if r < 0x20 {
				fmt.Fprintf(b, `\u%04x`, r)
			} else {
				b.WriteString(string(utf8.AppendRune(nil, r)))
			}
		}
	}
	b.WriteByte('"')
}

type ContainerSummary struct {
	Name  string `json:"name"`
	Image string `json:"image"`
	// State is "created", "running", "exited", ...
	State  string            `json:"state"`
	Status string            `json:"status"`
	Labels map[string]string `json:"labels"`
	// ImageID is the local ID (`sha256:…`) of the image the container runs, or "".
	ImageID string `json:"image_id,omitempty"`
}

// ImageSummary is a local image.
type ImageSummary struct {
	// ID is the local ID (`sha256:…`).
	ID string `json:"id"`
	// RepoTags are `repo:tag` names (empty for a dangling image).
	RepoTags []string `json:"repo_tags"`
	// RepoDigests are `repo@sha256:…` registry digests.
	RepoDigests []string `json:"repo_digests"`
}

// UploadFile is a file for Engine.UploadFiles.
type UploadFile struct {
	Name     string
	Data     []byte
	Mode     uint32
	UID, GID int
}

// Contents can be secret (proxy passwords), so no way of printing shows them.
func (f UploadFile) String() string {
	return fmt.Sprintf("UploadFile{name: %q, len: %d, mode: %o, uid: %d, gid: %d}",
		f.Name, len(f.Data), f.Mode, f.UID, f.GID)
}
func (f UploadFile) GoString() string             { return f.String() }
func (f UploadFile) MarshalJSON() ([]byte, error) { return json.Marshal(f.String()) }

// Engine is the container engine as the orchestrator sees it. Its errors are
// *EngineError. stacktest.Engine stands in for it in tests.
type Engine interface {
	Info(ctx context.Context) (EngineInfo, error)

	PullImage(ctx context.Context, image string) error
	ImageExists(ctx context.Context, image string) (bool, error)
	// ImageID is the local ID (`sha256:…`) of image, or "" when it isn't pulled.
	ImageID(ctx context.Context, image string) (string, error)
	// ListImages lists local images whose name matches reference (`repo` or `repo:tag`).
	ListImages(ctx context.Context, reference string) ([]ImageSummary, error)
	// RemoveImage never forces: images used by a container stay.
	RemoveImage(ctx context.Context, image string) error

	CreateNetwork(ctx context.Context, name string, labels map[string]string) error
	NetworkExists(ctx context.Context, name string) (bool, error)
	RemoveNetwork(ctx context.Context, name string) error

	CreateVolume(ctx context.Context, name string, labels map[string]string) error
	VolumeExists(ctx context.Context, name string) (bool, error)
	RemoveVolume(ctx context.Context, name string) error
	// ListVolumes names the volumes carrying label=value.
	ListVolumes(ctx context.Context, label, value string) ([]string, error)

	CreateContainer(ctx context.Context, spec *ContainerSpec) error
	StartContainer(ctx context.Context, name string) error
	StopContainer(ctx context.Context, name string) error
	RemoveContainer(ctx context.Context, name string) error
	// WaitContainer waits for the container to exit and returns its exit code.
	WaitContainer(ctx context.Context, name string) (int64, error)
	// ListContainers lists containers (also stopped ones) carrying label=value.
	ListContainers(ctx context.Context, label, value string) ([]ContainerSummary, error)
	// Logs are the last tail lines of stdout and stderr.
	Logs(ctx context.Context, name string, tail int) (string, error)
	// ReadFile reads one regular file out of a container (also a stopped one).
	ReadFile(ctx context.Context, container, path string) ([]byte, error)
	// UploadFiles writes files into directory dir of a created container (also
	// into volumes mounted there), with the given owner and mode.
	UploadFiles(ctx context.Context, container, dir string, files []UploadFile) error
}

// ImageRepo is the repository of an image reference, without tag or digest:
// `ghcr.io/work-fort/pylon:v1@sha256:…` → `ghcr.io/work-fort/pylon`.
func ImageRepo(image string) string {
	image, _, _ = strings.Cut(image, "@")
	return withoutTag(image)
}

func withoutTag(image string) string {
	if i := strings.LastIndexByte(image, ':'); i >= 0 && !strings.Contains(image[i:], "/") {
		return image[:i]
	}
	return image
}

// ImageVersion is the tag of an image reference, or "".
func ImageVersion(image string) string {
	image, _, _ = strings.Cut(image, "@")
	return strings.TrimPrefix(image[len(withoutTag(image)):], ":")
}
