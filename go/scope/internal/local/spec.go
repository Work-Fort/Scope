// SPDX-License-Identifier: Apache-2.0

package local

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
)

const (
	// flowEngineSocket is where Flow finds the engine socket (Flow's
	// --local-engine-socket default).
	flowEngineSocket = "/run/workfort/engine.sock"
	// seedSchema is the schema every seed file carries.
	seedSchema         = "workfort.local-seed/v1"
	localInitContainer = "workfort-pylon-init"
)

func containerName(service string) string { return "workfort-" + service }
func dataVolume(service string) string    { return "workfort-" + service + "-data" }
func seedVolume(consumer string) string   { return "workfort-seed-" + consumer }

// seedConsumers are all that `pylon local-init` makes a seed for: the services,
// the app and the keepers.
func seedConsumers() []string { return slices.Concat(stack.SeedConsumers, stack.Keepers) }

func addEnv(spec *stack.ContainerSpec, key, value string) {
	spec.Env = append(spec.Env, stack.EnvVar{Name: key, Value: value})
}

// hostPorts are the host ports of the frozen block.
type hostPorts struct{ base uint16 }

func (p hostPorts) url(s *stack.ServiceSpec) string {
	return fmt.Sprintf("http://127.0.0.1:%d", p.base+s.HTTP().HostOffset)
}

// svc is a service of a manifest that was checked to have it.
func svc(m *stack.Manifest, name string) *stack.ServiceSpec {
	s := m.Service(name)
	if s == nil {
		panic("local: the manifest was checked to have " + name)
	}
	return s
}

// pylonURL is Pylon's loopback URL, which is also the token issuer.
func pylonURL(m *stack.Manifest, ports hostPorts) string { return ports.url(svc(m, "pylon")) }

// localUser is who the local user is (local-init --user-name, --user-display-name).
type localUser struct {
	name        string
	displayName string
}

// localInitSpec is the one-shot `pylon local-init` container.
func localInitSpec(m *stack.Manifest, ports hostPorts, user localUser) *stack.ContainerSpec {
	pylon := svc(m, "pylon")
	services := slices.DeleteFunc(slices.Clone(stack.Services), func(s string) bool { return s == "pylon" })
	cmd := []string{
		"local-init",
		"--db", "/data/pylon.db",
		"--seed-out", "/seed/",
		"--issuer", pylonURL(m, ports),
		"--jwks-url", fmt.Sprintf("http://pylon:%d/.well-known/jwks.json", pylon.HTTP().Container),
		"--user-name", user.name,
	}
	if strings.TrimSpace(user.displayName) != "" {
		cmd = append(cmd, "--user-display-name", user.displayName)
	}
	cmd = append(cmd, "--services", strings.Join(services, ","))
	if GamesSupported(m) {
		// Pylon's key for Combine, which games need. Also added to an existing install.
		cmd = append(cmd, "--app-gateway")
	}
	// Pylon creates the keepers' Hive keys only here, at first setup.
	for _, k := range stack.Keepers {
		cmd = append(cmd, "--"+k)
	}
	cmd = append(cmd, "--owner", "pylon="+pylon.Owner)
	// The app reads its seed through the engine's API, as root.
	cmd = append(cmd, "--owner", "scope=0:0")
	// The sign-in keepers' seeds are read the same way. Neither has a service
	// container here; the keepers come later.
	for _, k := range stack.Keepers {
		cmd = append(cmd, "--owner", k+"=0:0")
	}
	for _, name := range services {
		cmd = append(cmd, "--owner", name+"="+svc(m, name).Owner)
	}
	for _, name := range services {
		cmd = append(cmd, "--service-url", name+"="+ports.url(svc(m, name)))
	}
	for _, name := range services {
		cmd = append(cmd, "--probe-url", fmt.Sprintf("%s=http://%s:%d", name, name, svc(m, name).HTTP().Container))
	}
	// With Flow's, Hive gets a key to start and stop agents on Flow.
	for _, name := range services {
		s := svc(m, name)
		cmd = append(cmd, "--peer-url", fmt.Sprintf("%s=http://%s:%d%s", name, name, s.HTTP().Container, deref(s.PeerPath)))
	}
	for _, name := range services {
		if name != "flow" {
			cmd = append(cmd, "--worker-scopes", name+"="+strings.Join(svc(m, name).WorkerScopes, ","))
		}
	}

	spec := stack.NewContainerSpec(localInitContainer, pylon.Reference())
	spec.Cmd = cmd
	spec.User = "0:0"
	spec.Labels = stack.Labels(stack.LabelService, "pylon-init")
	spec.Mounts = append(spec.Mounts, stack.VolumeMount(dataVolume("pylon"), "/data", false))
	for _, c := range seedConsumers() {
		spec.Mounts = append(spec.Mounts, stack.VolumeMount(seedVolume(c), "/seed/"+c, false))
	}
	return &spec
}

// gatewayUpdateSpec is the one-shot `pylon local-init` that gives an existing
// install Pylon's key for Combine. It changes nothing else and writes only
// Combine's seed.
func gatewayUpdateSpec(m *stack.Manifest, ports hostPorts) *stack.ContainerSpec {
	// The user is ignored on an initialized database, but required.
	spec := localInitSpec(m, ports, localUser{name: "workfort"})
	spec.Mounts = slices.DeleteFunc(spec.Mounts, func(v stack.Mount) bool {
		return v.Source != dataVolume("pylon") && v.Source != seedVolume("combine")
	})
	return spec
}

// serviceOptions is how a service container is started.
type serviceOptions struct {
	// withSeed mounts the service's seed read-only at /seed (first start only).
	withSeed bool
	// combineSeed mounts only Combine's seed: it holds Pylon's key for an existing install.
	combineSeed bool
	// games is where games are published; nil while the versions don't support them.
	games *gamePort
	// engineSocket is the host side of the engine socket Flow spawns workers with.
	engineSocket string
	maxWorkers   *uint32
	// keepers that run (switch on and this install has the key): Hive and Flow
	// are told about them. Empty while every switch is off.
	keepers []keeperPlan
}

// serviceSpec is the long-running container of service.
func serviceSpec(m *stack.Manifest, service string, ports hostPorts, opts serviceOptions) *stack.ContainerSpec {
	s := svc(m, service)
	spec := stack.NewContainerSpec(containerName(service), s.Reference())
	spec.Labels = stack.Labels(stack.LabelService, service)
	spec.Network = stack.NetworkAttach{Name: stack.Network, Aliases: []string{service}}
	spec.RestartPolicy = "unless-stopped"
	for _, p := range s.Ports {
		spec.Ports = append(spec.Ports, stack.PortPublish{
			ContainerPort: p.Container, HostIP: "127.0.0.1", HostPort: ports.base + p.HostOffset,
		})
	}
	env := func(k, v string) { addEnv(&spec, k, v) }
	mount := func(v stack.Mount) { spec.Mounts = append(spec.Mounts, v) }
	seed := func() {
		if opts.withSeed || opts.combineSeed && service == "combine" {
			mount(stack.VolumeMount(seedVolume(service), "/seed", true))
			// Found by it when the volume has to go.
			spec.Labels[stack.LabelSeed] = "1"
		}
	}
	http := s.HTTP().Container

	switch service {
	case "pylon":
		spec.Cmd = []string{"daemon", "--local-auth", "--db", "/data/pylon.db", "--bind", "0.0.0.0"}
		if g := opts.games; g != nil {
			port := strconv.Itoa(int(g.port))
			spec.Cmd = append(spec.Cmd, "--local-app-port", strconv.Itoa(int(gameContainerPort)), "--local-app-public-port", port)
			spec.Ports = append(spec.Ports, g.publish()...)
			spec.Labels[stack.LabelGamePort] = port
		}
		mount(stack.VolumeMount(dataVolume("pylon"), "/data", false))
	case "sharkfin":
		env("SHARKFIN_LOCAL_MODE", "true")
		env("SHARKFIN_DAEMON", fmt.Sprintf("0.0.0.0:%d", http))
		env("XDG_STATE_HOME", "/data")
		env("SHARKFIN_MEDIA_MAX_UPLOAD", "500MiB")
		mount(stack.VolumeMount(dataVolume("sharkfin"), "/data", false))
		seed()
	case "hive":
		env("HIVE_LOCAL_MODE", "true")
		env("HIVE_BIND", "0.0.0.0")
		env("HIVE_DB", "/data/hive.db")
		for _, k := range opts.keepers {
			env(k.def.hiveEnv, k.def.name)
		}
		mount(stack.VolumeMount(dataVolume("hive"), "/data", false))
		seed()
	case "flow":
		env("FLOW_WORKER_RUNTIME", "local")
		env("FLOW_BIND", "0.0.0.0")
		env("XDG_STATE_HOME", "/data")
		env("FLOW_LOCAL_WORKER_IMAGE", m.Adjutant.ACP.Reference())
		env("FLOW_LOCAL_NATIVE_WORKER_IMAGE", m.Adjutant.Native.Reference())
		env("FLOW_LOCAL_NETWORK", stack.Network)
		env("FLOW_LOCAL_TOOLS_VOLUME", m.Tools.Volume)
		env("FLOW_LOCAL_TOOLS_MOUNT", m.Tools.Mount)
		env("FLOW_LOCAL_FLOW_URL", fmt.Sprintf("http://flow:%d", http))
		env("FLOW_LOCAL_ENGINE_SOCKET", flowEngineSocket)
		if opts.maxWorkers != nil {
			env("FLOW_LOCAL_MAX_WORKERS", strconv.FormatUint(uint64(*opts.maxWorkers), 10))
		}
		// The keepers' folders, as the host sees them: Flow hands them to the engine.
		for _, k := range opts.keepers {
			env(k.def.flowDirEnv, k.shareHost)
		}
		mount(stack.VolumeMount(dataVolume("flow"), "/data", false))
		seed()
		if opts.engineSocket != "" {
			mount(stack.BindMount(opts.engineSocket, flowEngineSocket, false))
		}
	case "combine":
		spec.Cmd = []string{"serve", "--local-mode"}
		env("COMBINE_HTTP_PUBLIC_URL", ports.url(s))
		env("COMBINE_HTTP_INTERNAL_URLS", fmt.Sprintf("http://combine:%d", http))
		mount(stack.VolumeMount(dataVolume("combine"), "/combine-data", false))
		seed()
	}
	stamp(&spec, s.Image)
	return &spec
}

// stamp labels a finished spec with its fingerprint and the version of image.
func stamp(spec *stack.ContainerSpec, image string) {
	spec.Labels[stack.LabelSpec] = stack.SpecFingerprint(spec)
	if v := stack.ImageVersion(image); v != "" {
		spec.Labels[stack.LabelVersion] = v
	}
}

// needsRecreate: whether the container c must be recreated to run spec, for
// another image or other settings (containers from before the fingerprint label
// only compare images).
func needsRecreate(c stack.ContainerSummary, spec *stack.ContainerSpec) bool {
	if c.Image != spec.Image {
		return true
	}
	have, ok := c.Labels[stack.LabelSpec]
	return ok && have != spec.Labels[stack.LabelSpec]
}

// parseScopeSeed gives the app's client secret from /seed/scope/seed.json.
func parseScopeSeed(b []byte, issuer string) (string, error) {
	var seed struct {
		Schema  string `json:"schema"`
		Service string `json:"service"`
		OIDC    struct {
			Issuer       string `json:"issuer"`
			ClientSecret string `json:"client_secret"`
		} `json:"oidc"`
	}
	// The error could quote the file, so it isn't passed on.
	if json.Unmarshal(b, &seed) != nil {
		return "", errors.New("invalid scope seed: it is not JSON of the expected shape")
	}
	switch {
	case seed.Schema != seedSchema:
		return "", fmt.Errorf("unsupported seed schema %s", seed.Schema)
	case seed.Service != "scope":
		return "", fmt.Errorf("seed is for %s, not scope", seed.Service)
	case strings.TrimSpace(seed.OIDC.ClientSecret) == "":
		return "", errors.New("the scope seed has no oidc.client_secret")
	case strings.TrimRight(seed.OIDC.Issuer, "/") != strings.TrimRight(issuer, "/"):
		return "", fmt.Errorf("the seed's issuer %s is not %s", seed.OIDC.Issuer, issuer)
	}
	return seed.OIDC.ClientSecret, nil
}

// parseKeeperSeed gives the Hive key (peers.hive.key) in the seed of keeper. A
// missing or empty key is an error. Errors never contain the seed's content.
func parseKeeperSeed(b []byte, keeper string) (string, error) {
	var seed struct {
		Schema  string `json:"schema"`
		Service string `json:"service"`
		Peers   struct {
			Hive struct {
				Key string `json:"key"`
			} `json:"hive"`
		} `json:"peers"`
	}
	if json.Unmarshal(b, &seed) != nil {
		return "", fmt.Errorf("the %s seed is not valid JSON of the expected shape", keeper)
	}
	switch {
	case seed.Schema != seedSchema:
		return "", fmt.Errorf("unsupported %s seed schema %s", keeper, seed.Schema)
	case seed.Service != keeper:
		return "", fmt.Errorf("seed is for %s, not %s", seed.Service, keeper)
	case strings.TrimSpace(seed.Peers.Hive.Key) == "":
		return "", fmt.Errorf("the %s seed has no peers.hive.key", keeper)
	}
	return seed.Peers.Hive.Key, nil
}

func ptr[T any](v T) *T { return &v }

func deref[T any](p *T) T {
	if p == nil {
		var zero T
		return zero
	}
	return *p
}
