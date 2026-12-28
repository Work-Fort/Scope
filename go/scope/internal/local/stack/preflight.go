// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"context"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	gib = 1 << 30
	// RAMWarnBytes: below this the stack runs, but slowly; warn.
	RAMWarnBytes = 6 * gib
	// RAMLowBytes: below this run one agent at a time.
	RAMLowBytes = 8 * gib
	// DiskWarnBytes is about what images, volumes and tool downloads need.
	DiskWarnBytes = 10 * gib
)

type Platform string

const (
	Linux   Platform = "linux"
	MacOS   Platform = "mac_os"
	Windows Platform = "windows"
)

func CurrentPlatform() Platform {
	switch runtime.GOOS {
	case "darwin":
		return MacOS
	case "windows":
		return Windows
	}
	return Linux
}

// EndpointCandidate is one place an engine socket may be.
type EndpointCandidate struct {
	// Endpoint is `unix:///…`, `npipe:////./pipe/…` or `tcp://…`.
	Endpoint string `json:"endpoint"`
	// Source is where the candidate came from (`DOCKER_HOST`, `Docker Desktop`, …).
	Source string `json:"source"`
}

// HostEnv is what preflight needs from the environment, so tests can supply it.
type HostEnv struct {
	Vars map[string]string
	// Home is "" and UID negative when there is none.
	Home string
	UID  int
}

func CurrentHostEnv() HostEnv {
	env := HostEnv{Vars: map[string]string{}, UID: os.Getuid()}
	for _, kv := range os.Environ() {
		if k, v, ok := strings.Cut(kv, "="); ok && k != "" {
			env.Vars[k] = v
		}
	}
	env.Home = os.Getenv("HOME")
	if env.Home == "" {
		env.Home = os.Getenv("USERPROFILE")
	}
	return env
}

func (e HostEnv) get(k string) string { return strings.TrimSpace(e.Vars[k]) }

// anyCase also takes the lower-case variable (proxy variables come in both).
func (e HostEnv) anyCase(k string) string {
	if v := e.get(k); v != "" {
		return v
	}
	return e.get(strings.ToLower(k))
}

// CandidateEndpoints are the places to look for an engine, most specific first.
func CandidateEndpoints(platform Platform, env HostEnv) []EndpointCandidate {
	out := []EndpointCandidate{}
	push := func(endpoint, source string) {
		if !slices.ContainsFunc(out, func(c EndpointCandidate) bool { return c.Endpoint == endpoint }) {
			out = append(out, EndpointCandidate{endpoint, source})
		}
	}
	inHome := func(rel, source string) {
		if env.Home != "" {
			push("unix://"+strings.TrimRight(env.Home, "/")+"/"+rel, source)
		}
	}
	if h := env.get("DOCKER_HOST"); h != "" {
		push(h, "DOCKER_HOST")
	}
	switch platform {
	case Windows:
		push("npipe:////./pipe/docker_engine", "Docker Desktop")
		push("npipe:////./pipe/podman-machine-default", "Podman Desktop")
	case MacOS:
		inHome(".docker/run/docker.sock", "Docker Desktop")
		inHome(".orbstack/run/docker.sock", "OrbStack")
		inHome(".colima/default/docker.sock", "Colima")
		inHome(".colima/docker.sock", "Colima")
		inHome(".local/share/containers/podman/machine/podman.sock", "Podman Desktop")
		inHome(".local/share/containers/podman/machine/qemu/podman.sock", "Podman Desktop")
		push("unix:///var/run/docker.sock", "Docker")
	case Linux:
		push("unix:///var/run/docker.sock", "Docker")
		inHome(".docker/desktop/docker.sock", "Docker Desktop")
		if rt := env.get("XDG_RUNTIME_DIR"); rt != "" {
			push("unix://"+rt+"/podman/podman.sock", "Podman (rootless)")
			push("unix://"+rt+"/docker.sock", "Docker (rootless)")
		}
		if env.UID >= 0 {
			push(fmt.Sprintf("unix:///run/user/%d/podman/podman.sock", env.UID), "Podman (rootless)")
		}
		push("unix:///run/podman/podman.sock", "Podman (rootful)")
		inHome(".colima/default/docker.sock", "Colima")
	}
	return out
}

// EndpointMayExist is false for a Unix socket that isn't there: skip it without
// connecting.
func EndpointMayExist(endpoint string) bool {
	path, ok := strings.CutPrefix(endpoint, "unix://")
	if !ok {
		return true
	}
	_, err := os.Stat(path)
	return err == nil
}

// HostAlias is how containers reach the host.
func HostAlias(flavor string) string {
	if flavor == "podman" {
		return "host.containers.internal"
	}
	return "host.docker.internal"
}

// EngineSocketBindSource is where Flow finds the engine socket to spawn workers:
// on Linux the host path; in the Docker Desktop, OrbStack, Colima and Podman
// machine VMs the socket inside the VM. A TCP engine has none ("").
func EngineSocketBindSource(platform Platform, flavor, endpoint string) string {
	path, unix := strings.CutPrefix(endpoint, "unix://")
	switch {
	case !unix && !strings.HasPrefix(endpoint, "npipe://"):
		return ""
	case platform == Linux && unix:
		return path
	case platform == Linux:
		return ""
	case flavor == "podman":
		return "/run/podman/podman.sock"
	}
	return "/var/run/docker.sock"
}

type PortBlock struct {
	Base uint16 `json:"base"`
	Size uint16 `json:"size"`
}

func (b PortBlock) Ports() []uint16 {
	out := make([]uint16, b.Size)
	for i := range out {
		out[i] = b.Base + uint16(i)
	}
	return out
}

// SelectPortBlock is the first block whose ports are all free, avoiding reserved
// ports. A frozen block (after init; nil before) is the only candidate.
func SelectPortBlock(spec PortBlockSpec, frozen *uint16, isFree func(port uint16) bool) (PortBlock, error) {
	var candidates []int
	if frozen != nil {
		candidates = []int{int(*frozen)}
	} else {
		for i := range int(spec.MaxCandidates) {
			candidates = append(candidates, int(spec.FirstBase)+i*int(spec.Size))
		}
	}
	for _, base := range candidates {
		last := base + int(spec.Size) - 1
		if last > 65535 || spec.Size == 0 {
			continue
		}
		block := PortBlock{uint16(base), spec.Size}
		ports := block.Ports()
		if slices.ContainsFunc(ports, func(p uint16) bool { return slices.Contains(spec.Reserved, p) }) {
			continue
		}
		if !slices.ContainsFunc(ports, func(p uint16) bool { return !isFree(p) }) {
			return block, nil
		}
		if frozen != nil {
			return PortBlock{}, fmt.Errorf("the Local WorkFort ports %d–%d are in use by another program; "+
				"free them, or reset Local WorkFort to choose new ports", base, last)
		}
	}
	return PortBlock{}, fmt.Errorf("no free block of local ports was found")
}

// LoopbackPortFree says whether nothing listens on 127.0.0.1:port.
func LoopbackPortFree(port uint16) bool {
	l, err := net.Listen("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(int(port))))
	if err != nil {
		return false
	}
	l.Close()
	return true
}

type Resources struct {
	MemTotalBytes uint64  `json:"mem_total_bytes"`
	DiskFreeBytes *uint64 `json:"disk_free_bytes"`
	// ConcurrencyHint is how many agents to run at once.
	ConcurrencyHint uint32   `json:"concurrency_hint"`
	Warnings        []string `json:"warnings"`
}

// AssessResources takes nil for an unknown amount of free disk space.
func AssessResources(memTotal uint64, diskFree *uint64) Resources {
	r := Resources{MemTotalBytes: memTotal, DiskFreeBytes: diskFree, ConcurrencyHint: 1, Warnings: []string{}}
	if memTotal >= RAMLowBytes {
		r.ConcurrencyHint = uint32(min(memTotal/gib/8+1, 4))
	}
	if memTotal < RAMWarnBytes {
		r.Warnings = append(r.Warnings, fmt.Sprintf(
			"Only %.1f GiB of memory is available to containers; Local WorkFort needs at least 6 GiB to run well.",
			float64(memTotal)/gib))
	}
	if diskFree != nil && *diskFree < DiskWarnBytes {
		r.Warnings = append(r.Warnings, fmt.Sprintf(
			"Only %.1f GiB of disk space is free; Local WorkFort needs about 10 GiB.", float64(*diskFree)/gib))
	}
	return r
}

// ProxyEnv is the proxy settings found on this machine, without credentials.
type ProxyEnv struct {
	HTTPProxy      *string `json:"http_proxy"`
	HTTPSProxy     *string `json:"https_proxy"`
	NoProxy        *string `json:"no_proxy"`
	HasCredentials bool    `json:"has_credentials"`
}

// RedactProxy removes `user:password@` from a proxy URL and says whether it had one.
func RedactProxy(raw string) (string, bool) {
	u, ok := parseProxyURL(raw)
	if !ok {
		// Without a scheme, `user:password@proxy:3128` is no URL, or one in which
		// nothing says that this is a password: show none of it.
		return "(not a valid URL)", strings.Contains(raw, "@")
	}
	had := u.hasCredentials()
	u.user, u.password = "", ""
	return u.String(), had
}

func ReadProxyEnv(env HostEnv) ProxyEnv {
	var out ProxyEnv
	get := func(k string) *string {
		v := env.anyCase(k)
		if v == "" {
			return nil
		}
		r, had := RedactProxy(v)
		out.HasCredentials = out.HasCredentials || had
		return &r
	}
	out.HTTPProxy, out.HTTPSProxy = get("HTTP_PROXY"), get("HTTPS_PROXY")
	if v := env.anyCase("NO_PROXY"); v != "" {
		out.NoProxy = &v
	}
	return out
}

// CABundle is an extra CA bundle named by the environment.
type CABundle struct {
	Source       string `json:"source"`
	Path         string `json:"path"`
	Certificates int    `json:"certificates"`
}

var caVars = []string{"NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"}

// ReadCABundles reads (never writes) the CA bundles the environment points at.
func ReadCABundles(env HostEnv) []CABundle {
	out := []CABundle{}
	for _, name := range caVars {
		path := env.get(name)
		if path == "" || slices.ContainsFunc(out, func(b CABundle) bool { return b.Path == path }) {
			continue
		}
		text, err := os.ReadFile(filepath.Clean(path))
		if err != nil || !utf8.Valid(text) {
			continue
		}
		if n := CountPEMCertificates(string(text)); n > 0 {
			out = append(out, CABundle{name, path, n})
		}
	}
	return out
}

func CountPEMCertificates(pem string) int {
	return strings.Count(pem, "-----BEGIN CERTIFICATE-----")
}

// EngineProbe is one endpoint that preflight tried.
type EngineProbe struct {
	Endpoint string `json:"endpoint"`
	Source   string `json:"source"`
	OK       bool   `json:"ok"`
	Error    string `json:"error,omitempty"`
}

// PreflightReport is what the machine offers for a Local WorkFort.
type PreflightReport struct {
	// Engine is the engine that answered, if any.
	Engine         *EngineInfo   `json:"engine"`
	EngineEndpoint *string       `json:"engine_endpoint"`
	EnginesTried   []EngineProbe `json:"engines_tried"`
	ArchSupported  bool          `json:"arch_supported"`
	Resources      *Resources    `json:"resources"`
	PortBlock      *PortBlock    `json:"port_block"`
	PortError      *string       `json:"port_error"`
	HostAlias      *string       `json:"host_alias"`
	Proxy          ProxyEnv      `json:"proxy"`
	CABundles      []CABundle    `json:"ca_bundles"`
	// Initialized already (the port block is frozen).
	Initialized bool `json:"initialized"`
	// Guidance to install an engine when none answered.
	Guidance *string `json:"guidance"`
}

const NoEngineGuidance = "No Docker or Podman was found. Install Docker Desktop " +
	"(https://docs.docker.com/get-docker/), OrbStack (https://orbstack.dev), Colima " +
	"(https://github.com/abiosoft/colima) or Podman Desktop (https://podman-desktop.io), start it, " +
	"and run the check again."

// PreflightInput is what BuildReport looks at.
type PreflightInput struct {
	// Engine that answered at Endpoint; nil when none did.
	Engine       Engine
	Endpoint     string
	EnginesTried []EngineProbe
	PortSpec     PortBlockSpec
	// FrozenBase is nil before the first setup.
	FrozenBase  *uint16
	Initialized bool
	// IsFree is LoopbackPortFree when nil.
	IsFree func(port uint16) bool
	// DiskFree is nil when unknown.
	DiskFree *uint64
	Env      HostEnv
}

// BuildReport runs only when the user asks for the check.
func BuildReport(ctx context.Context, in PreflightInput) PreflightReport {
	r := PreflightReport{
		EnginesTried: in.EnginesTried, Proxy: ReadProxyEnv(in.Env), CABundles: ReadCABundles(in.Env),
		Initialized: in.Initialized,
	}
	if r.EnginesTried == nil {
		r.EnginesTried = []EngineProbe{}
	}
	if in.Engine == nil {
		g := NoEngineGuidance
		r.Guidance = &g
		return r
	}
	info, err := in.Engine.Info(ctx)
	if err != nil {
		g := fmt.Sprintf("The container engine did not answer: %v", err)
		r.Guidance = &g
		return r
	}
	res, alias := AssessResources(info.MemTotal, in.DiskFree), HostAlias(info.Flavor)
	r.ArchSupported = info.Arch == "amd64" || info.Arch == "arm64"
	r.Resources, r.HostAlias, r.Engine, r.EngineEndpoint = &res, &alias, &info, &in.Endpoint
	isFree := in.IsFree
	if isFree == nil {
		isFree = LoopbackPortFree
	}
	if in.Initialized {
		// Our own containers hold the frozen ports.
		isFree = func(uint16) bool { return true }
	}
	if b, err := SelectPortBlock(in.PortSpec, in.FrozenBase, isFree); err != nil {
		msg := err.Error()
		r.PortError = &msg
	} else {
		r.PortBlock = &b
	}
	return r
}
