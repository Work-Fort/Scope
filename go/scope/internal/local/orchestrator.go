// SPDX-License-Identifier: Apache-2.0

package local

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
)

const (
	logTailOnError = 40
	// gamePortTries: looks at the game port before it counts as taken, one
	// health interval apart.
	gamePortTries = 5
)

// Progress is one local://boot-progress or local://update-progress event.
type Progress struct {
	// Step: pull, network, volumes, local_init, seed, start, health,
	// seed_cleanup, register, stop, reset, games, keeper, done; and for updates
	// check, workers, tools, recreate, agents, prune.
	Step    string  `json:"step"`
	Service *string `json:"service,omitempty"`
	// Status: running, done, error, or waiting (for a confirmation).
	Status  string `json:"status"`
	Message string `json:"message"`
}

// ServiceStatus is a service in Status.
type ServiceStatus struct {
	Name      string `json:"name"`
	Container string `json:"container"`
	// State is the engine's (running, exited, …) or missing.
	State   string  `json:"state"`
	Healthy bool    `json:"healthy"`
	URL     *string `json:"url"`
}

// Status answers local_status and local_start.
type Status struct {
	Initialized bool                  `json:"initialized"`
	PortBase    *uint16               `json:"port_base"`
	PylonURL    *string               `json:"pylon_url"`
	Fort        *stack.LocalFortEntry `json:"fort"`
	Services    []ServiceStatus       `json:"services"`
	// Keepers are the sign-in keepers: switch, key and container state.
	Keepers []KeeperStatus `json:"keepers"`
	// Others are the other Local WorkFort containers (agent workers, helpers).
	Others []stack.ContainerSummary `json:"others"`
}

// orchestrator runs the containers of one Local WorkFort from one manifest.
type orchestrator struct {
	engine   stack.Engine
	manifest *stack.Manifest
	paths    stack.LocalPaths
	secrets  *stack.SecretStore
	// healthy asks the health check of a published port.
	healthy        func(ctx context.Context, url string) bool
	loopback       loopback
	progress       func(Progress)
	platform       stack.Platform
	healthTimeout  time.Duration
	healthInterval time.Duration
}

// httpHealthy is an orchestrator's healthy through client.
func httpHealthy(client *http.Client) func(context.Context, string) bool {
	return func(ctx context.Context, url string) bool {
		ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
		if err != nil {
			return false
		}
		res, err := client.Do(req)
		if err != nil {
			return false
		}
		res.Body.Close()
		return res.StatusCode >= 200 && res.StatusCode <= 299
	}
}

func ignoreMissing(err error) error {
	if stack.IsNotFound(err) {
		return nil
	}
	return err
}

func sleep(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

func timestamp() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func (o *orchestrator) emit(step, service, status, message string) {
	p := Progress{Step: step, Status: status, Message: message}
	if service != "" {
		p.Service = &service
	}
	o.progress(p)
}

// fail reports err as an event and returns it.
func (o *orchestrator) fail(step, service string, err error) error {
	o.emit(step, service, "error", err.Error())
	return err
}

var errNotInitialized = errors.New("Local WorkFort is not initialized")

func (o *orchestrator) requireConfig() (stack.LocalConfig, error) {
	cfg, err := o.paths.LoadConfig()
	if err != nil {
		return stack.LocalConfig{}, err
	}
	if cfg == nil || !cfg.Initialized {
		return stack.LocalConfig{}, errNotInitialized
	}
	return *cfg, nil
}

func (o *orchestrator) serviceOptions(cfg stack.LocalConfig, withSeed bool) serviceOptions {
	opts := serviceOptions{
		withSeed:     withSeed,
		engineSocket: stack.EngineSocketBindSource(o.platform, cfg.EngineFlavor, cfg.EngineEndpoint),
		maxWorkers:   cfg.MaxWorkers,
		keepers:      o.activeKeepers(),
	}
	if cfg.GamePort != nil && GamesSupported(o.manifest) {
		opts.games = &gamePort{port: *cfg.GamePort, ipv6: o.loopback.hasIPv6()}
	}
	return opts
}

func (o *orchestrator) ensureNetwork(ctx context.Context) error {
	there, err := o.engine.NetworkExists(ctx, stack.Network)
	if err != nil || there {
		return err
	}
	if err := o.engine.CreateNetwork(ctx, stack.Network, stack.Labels()); err != nil {
		return o.fail("network", "", err)
	}
	return nil
}

// init sets up a new Local WorkFort with the port block chosen by preflight.
func (o *orchestrator) init(ctx context.Context, cfg stack.LocalConfig, user localUser) (*stack.LocalFortEntry, error) {
	existing, err := o.paths.LoadConfig()
	if err != nil {
		return nil, err
	}
	if existing != nil && existing.Initialized {
		return nil, errors.New("Local WorkFort is already initialized; start it, or reset it first")
	}
	// A failed earlier attempt may have left a half-initialized Pylon database,
	// which local-init would not seed again.
	if err := o.removeResources(ctx); err != nil {
		return nil, err
	}

	cfg.Initialized, cfg.InitializedAt, cfg.AppGateway = false, nil, false
	if cfg, err = o.withGamePort(cfg); err != nil {
		return nil, err
	}
	// Freeze the port block before the issuer is baked into tokens.
	if err := o.paths.SaveConfig(&cfg); err != nil {
		return nil, err
	}
	ports := hostPorts{cfg.PortBase}
	m := o.manifest

	for _, image := range m.AllImages() {
		o.emit("pull", "", "running", "Downloading "+image)
		if err := o.engine.PullImage(ctx, image); err != nil {
			return nil, o.fail("pull", "", err)
		}
	}
	o.emit("pull", "", "done", "Images downloaded")

	if err := o.ensureNetwork(ctx); err != nil {
		return nil, err
	}
	o.emit("network", "", "done", "Network "+stack.Network+" ready")

	for _, s := range stack.Services {
		if err := o.engine.CreateVolume(ctx, dataVolume(s), stack.Labels(stack.LabelService, s)); err != nil {
			return nil, o.fail("volumes", s, err)
		}
	}
	if err := o.engine.CreateVolume(ctx, m.Tools.Volume, stack.Labels(stack.LabelService, "tools")); err != nil {
		return nil, o.fail("volumes", "", err)
	}
	for _, c := range seedConsumers() {
		if err := o.engine.CreateVolume(ctx, seedVolume(c), stack.Labels(stack.LabelSeed, "1")); err != nil {
			return nil, o.fail("volumes", c, err)
		}
	}
	o.emit("volumes", "", "done", "Volumes created")

	o.emit("local_init", "pylon", "running", "Creating keys and the local user")
	if err := o.localInit(ctx, localInitSpec(m, ports, user), pylonURL(m, ports)); err != nil {
		return nil, err
	}
	o.emit("local_init", "pylon", "done", "Keys and local user created")

	// First start, with seeds.
	opts := o.serviceOptions(cfg, true)
	for _, s := range stack.Services {
		spec := serviceSpec(m, s, ports, opts)
		if err := o.createAndStart(ctx, spec); err != nil {
			return nil, err
		}
	}
	if err := o.waitHealthy(ctx, ports); err != nil {
		return nil, err
	}

	// Restart without the seed mounts so the seed volumes can go.
	opts = o.serviceOptions(cfg, false)
	for _, s := range stack.Services {
		if s == "pylon" {
			continue
		}
		spec := serviceSpec(m, s, ports, opts)
		if err := o.recreate(ctx, spec); err != nil {
			return nil, err
		}
	}
	if err := o.waitHealthy(ctx, ports); err != nil {
		return nil, err
	}
	if err := o.removeSeedVolumes(ctx); err != nil {
		return nil, err
	}
	// A keeper that is switched on starts after Hive; it never fails the setup.
	o.reconcileKeepers(ctx)

	fort := stack.NewLocalFortEntry(pylonURL(m, ports))
	if err := o.paths.Write(o.paths.Fort(), fort); err != nil {
		return nil, err
	}
	cfg.Initialized, cfg.InitializedAt, cfg.AppGateway = true, ptr(timestamp()), GamesSupported(m)
	if err := o.paths.SaveConfig(&cfg); err != nil {
		return nil, err
	}
	o.emit("register", "", "done", fort.Name+" is ready")
	o.emit("done", "", "done", "Local WorkFort is running")
	return &fort, nil
}

// localInit runs the one-shot `pylon local-init` and keeps the app's client
// secret and the keepers' Hive keys; nothing else leaves the seed volumes.
func (o *orchestrator) localInit(ctx context.Context, spec *stack.ContainerSpec, issuer string) error {
	if err := o.engine.CreateContainer(ctx, spec); err != nil {
		return o.fail("local_init", "pylon", err)
	}
	if err := o.engine.StartContainer(ctx, spec.Name); err != nil {
		return o.fail("local_init", "pylon", err)
	}
	code, err := o.engine.WaitContainer(ctx, spec.Name)
	if err != nil {
		return o.fail("local_init", "pylon", err)
	}
	if code != 0 {
		logs, _ := o.engine.Logs(ctx, spec.Name, logTailOnError)
		_ = o.engine.RemoveContainer(ctx, spec.Name)
		return o.fail("local_init", "pylon", localInitExited(code, logs))
	}

	appSeed, appErr := o.engine.ReadFile(ctx, spec.Name, "/seed/scope/seed.json")
	keeperSeeds, keeperErrs := map[string][]byte{}, map[string]error{}
	for _, k := range stack.Keepers {
		keeperSeeds[k], keeperErrs[k] = o.engine.ReadFile(ctx, spec.Name, "/seed/"+k+"/seed.json")
	}
	_ = o.engine.RemoveContainer(ctx, spec.Name)
	if appErr != nil {
		return o.fail("seed", "", appErr)
	}
	secret, err := parseScopeSeed(appSeed, issuer)
	if err != nil {
		return o.fail("seed", "", err)
	}
	// Parse everything before storing anything.
	keys := map[string]string{}
	for _, k := range stack.Keepers {
		if keeperErrs[k] != nil {
			return o.fail("seed", "", fmt.Errorf("%s seed: %w", k, keeperErrs[k]))
		}
		if keys[k], err = parseKeeperSeed(keeperSeeds[k], k); err != nil {
			return o.fail("seed", "", err)
		}
	}
	if err := o.secrets.Set(stack.OIDCClientSecretKey(stack.LocalFortID), secret); err != nil {
		return o.fail("seed", "", err)
	}
	for _, k := range stack.Keepers {
		if err := o.secrets.Set(stack.KeeperKeyName(k), keys[k]); err != nil {
			return o.fail("seed", "", err)
		}
	}
	return nil
}

func localInitExited(code int64, logs string) error {
	return fmt.Errorf("pylon local-init exited with %d: %s", code, strings.TrimSpace(logs))
}

// withGamePort is cfg with a port for games, if the versions support them.
func (o *orchestrator) withGamePort(cfg stack.LocalConfig) (stack.LocalConfig, error) {
	if cfg.GamePort == nil && GamesSupported(o.manifest) {
		port, err := chooseGamePort(o.manifest, cfg.PortBase, o.loopback)
		if err != nil {
			return cfg, o.fail("games", "pylon", err)
		}
		cfg.GamePort = &port
	}
	return cfg, nil
}

// needsGamesSetup: whether this install still lacks what games need: a port, and
// Pylon's key for Combine.
func (o *orchestrator) needsGamesSetup(cfg stack.LocalConfig) bool {
	return GamesSupported(o.manifest) && (cfg.GamePort == nil || !cfg.AppGateway)
}

// reserveGamePort is cfg with a game port that is saved and usable. Call it
// before stopping or removing anything: if another program has the port, this
// fails and what runs keeps running. Our own Pylon may have it.
func (o *orchestrator) reserveGamePort(ctx context.Context, cfg stack.LocalConfig) (stack.LocalConfig, error) {
	if !GamesSupported(o.manifest) {
		return cfg, nil
	}
	chosen := cfg.GamePort == nil
	cfg, err := o.withGamePort(cfg)
	if err != nil {
		return cfg, err
	}
	if chosen {
		if err := o.paths.SaveConfig(&cfg); err != nil {
			return cfg, err
		}
	}
	all, err := o.containersByName(ctx)
	if err != nil {
		return cfg, err
	}
	pylon := all[containerName("pylon")]
	if pylon.State == "running" && pylon.Labels[stack.LabelGamePort] == strconv.Itoa(int(*cfg.GamePort)) {
		return cfg, nil
	}
	return cfg, o.waitPortFree(ctx, *cfg.GamePort)
}

// beginGamesSetup is the first half of preparing an existing install for games,
// after reserveGamePort. Pylon and Combine are removed (their data stays) and
// Combine's seed volume holds Pylon's key. The caller creates both with
// combineSeed, waits until they are healthy and calls finishGamesSetup. Until
// that succeeded, every run starts over, so an interrupted one only has to be
// repeated.
func (o *orchestrator) beginGamesSetup(ctx context.Context, cfg stack.LocalConfig) error {
	const step = "games"
	o.emit(step, "pylon", "running", "Setting up games")
	for _, name := range []string{"pylon", "combine"} {
		image := svc(o.manifest, name).Reference()
		here, err := o.engine.ImageExists(ctx, image)
		if err == nil && !here {
			err = o.engine.PullImage(ctx, image)
		}
		if err != nil {
			return o.fail("pull", name, err)
		}
	}
	before, err := o.containersByName(ctx)
	if err != nil {
		return err
	}
	if err := o.startGatewayInit(ctx, hostPorts{cfg.PortBase}); err != nil {
		// local-init didn't run, so Pylon's database is as it was and what ran
		// before can run again.
		for _, name := range []string{"pylon", "combine"} {
			if before[containerName(name)].State != "running" {
				continue
			}
			if e := o.engine.StartContainer(ctx, containerName(name)); e != nil {
				e = o.fail(step, name, fmt.Errorf("%s could not be started again: %w", name, e))
				err = fmt.Errorf("%w; %w", err, e)
			}
		}
		return err
	}
	// From here on the old Pylon must not run again: local-init upgrades the
	// database as soon as it opens it, even if it fails afterwards.
	if err := o.finishGatewayInit(ctx); err != nil {
		return err
	}
	for _, name := range []string{"combine", "pylon"} {
		if err := ignoreMissing(o.engine.RemoveContainer(ctx, containerName(name))); err != nil {
			return o.fail(step, name, err)
		}
	}
	return nil
}

// startGatewayInit stops Pylon and Combine and starts local-init for an existing
// install, with an empty seed volume for Combine.
func (o *orchestrator) startGatewayInit(ctx context.Context, ports hostPorts) error {
	const step = "games"
	for _, name := range []string{"combine", "pylon"} {
		if err := ignoreMissing(o.engine.StopContainer(ctx, containerName(name))); err != nil {
			return o.fail(step, name, err)
		}
	}
	// Left over from an interrupted run. The volume must be empty, and engines
	// keep a volume while a container uses it, also a stopped one.
	if err := ignoreMissing(o.engine.RemoveContainer(ctx, localInitContainer)); err != nil {
		return o.fail(step, "pylon", err)
	}
	seeded, err := o.engine.ListContainers(ctx, stack.LabelSeed, "1")
	if err != nil {
		return o.fail(step, "", err)
	}
	for _, c := range seeded {
		if err := ignoreMissing(o.engine.RemoveContainer(ctx, c.Name)); err != nil {
			return o.fail(step, "", err)
		}
	}
	if err := o.removeSeedVolumes(ctx); err != nil {
		return err
	}
	if err := o.engine.CreateVolume(ctx, seedVolume("combine"), stack.Labels(stack.LabelSeed, "1")); err != nil {
		return o.fail(step, "combine", err)
	}
	spec := gatewayUpdateSpec(o.manifest, ports)
	if err := o.engine.CreateContainer(ctx, spec); err != nil {
		return o.fail(step, "pylon", err)
	}
	if err := o.engine.StartContainer(ctx, spec.Name); err != nil {
		_ = o.engine.RemoveContainer(ctx, spec.Name)
		return o.fail(step, "pylon", err)
	}
	return nil
}

// finishGatewayInit waits for local-init. Afterwards Combine's seed volume holds
// Pylon's key.
func (o *orchestrator) finishGatewayInit(ctx context.Context) error {
	code, err := o.engine.WaitContainer(ctx, localInitContainer)
	var logs string
	if err != nil || code != 0 {
		logs, _ = o.engine.Logs(ctx, localInitContainer, logTailOnError)
	}
	_ = o.engine.RemoveContainer(ctx, localInitContainer)
	if err == nil && code != 0 {
		err = localInitExited(code, logs)
	}
	if err != nil {
		return o.fail("games", "pylon", err)
	}
	return nil
}

// finishGamesSetup is the second half: Combine is healthy, so it has the key.
// Runs it without the seed, deletes the seed and records that games are ready.
func (o *orchestrator) finishGamesSetup(ctx context.Context, cfg stack.LocalConfig) error {
	ports := hostPorts{cfg.PortBase}
	spec := serviceSpec(o.manifest, "combine", ports, o.serviceOptions(cfg, false))
	if err := o.recreate(ctx, spec); err != nil {
		return err
	}
	if err := o.waitHealthy(ctx, ports); err != nil {
		return err
	}
	if err := o.removeSeedVolumes(ctx); err != nil {
		return err
	}
	cfg.AppGateway = true
	if err := o.paths.SaveConfig(&cfg); err != nil {
		return err
	}
	o.emit("games", "pylon", "done", "Games are set up")
	return nil
}

// waitPortFree fails with a clear message if another program has the game port.
// Engines free a port a moment after its container stops.
func (o *orchestrator) waitPortFree(ctx context.Context, port uint16) error {
	for range gamePortTries {
		if o.loopback.isFree(port) {
			return nil
		}
		if err := sleep(ctx, o.healthInterval); err != nil {
			return err
		}
	}
	return o.fail("start", "pylon", gamePortTaken(port))
}

func (o *orchestrator) createAndStart(ctx context.Context, spec *stack.ContainerSpec) error {
	service := spec.Labels[stack.LabelService]
	if port, ok := publishedGamePort(spec); ok {
		if err := o.waitPortFree(ctx, port); err != nil {
			return err
		}
	}
	o.emit("start", service, "running", "Starting "+spec.Name)
	if err := o.engine.CreateContainer(ctx, spec); err != nil {
		return o.fail("start", service, err)
	}
	if err := o.engine.StartContainer(ctx, spec.Name); err != nil {
		return o.fail("start", service, err)
	}
	return nil
}

// recreate replaces the container of spec. Its volumes stay.
func (o *orchestrator) recreate(ctx context.Context, spec *stack.ContainerSpec) error {
	_ = o.engine.StopContainer(ctx, spec.Name)
	if err := ignoreMissing(o.engine.RemoveContainer(ctx, spec.Name)); err != nil {
		return err
	}
	return o.createAndStart(ctx, spec)
}

// waitHealthy waits until every service answers its health check.
func (o *orchestrator) waitHealthy(ctx context.Context, ports hostPorts) error {
	deadline := time.Now().Add(o.healthTimeout)
	for _, name := range stack.Services {
		s := svc(o.manifest, name)
		o.emit("health", name, "running", "Waiting for "+name)
		for !o.healthy(ctx, ports.url(s)+s.HealthPath) {
			if !time.Now().Before(deadline) {
				logs, _ := o.engine.Logs(ctx, containerName(name), logTailOnError)
				return o.fail("health", name, fmt.Errorf("%s did not become healthy: %s", name, strings.TrimSpace(logs)))
			}
			if err := sleep(ctx, o.healthInterval); err != nil {
				return err
			}
		}
		o.emit("health", name, "done", name+" is healthy")
	}
	return nil
}

// removeSeedVolumes deletes every seed volume (the whole volume) and checks that
// it is gone.
func (o *orchestrator) removeSeedVolumes(ctx context.Context) error {
	var names []string
	for _, c := range seedConsumers() {
		names = append(names, seedVolume(c))
	}
	labelled, err := o.engine.ListVolumes(ctx, stack.LabelSeed, "1")
	if err != nil {
		return err
	}
	for _, v := range labelled {
		if !slices.Contains(names, v) {
			names = append(names, v)
		}
	}
	for _, v := range names {
		if err := ignoreMissing(o.engine.RemoveVolume(ctx, v)); err != nil {
			return o.fail("seed_cleanup", "", err)
		}
	}
	for _, v := range names {
		there, err := o.engine.VolumeExists(ctx, v)
		if err != nil {
			return err
		}
		if there {
			return o.fail("seed_cleanup", "", fmt.Errorf("seed volume %s could not be removed", v))
		}
	}
	o.emit("seed_cleanup", "", "done", "Seed volumes removed")
	return nil
}

// start starts an initialized Local WorkFort, recreating containers whose image
// changed with an app update (volumes stay).
func (o *orchestrator) start(ctx context.Context) (*Status, error) {
	cfg, err := o.requireConfig()
	if err != nil {
		return nil, err
	}
	ports := hostPorts{cfg.PortBase}
	if err := o.ensureNetwork(ctx); err != nil {
		return nil, err
	}
	gamesSetup := o.needsGamesSetup(cfg)
	if cfg, err = o.reserveGamePort(ctx, cfg); err != nil {
		return nil, err
	}
	if gamesSetup {
		if err := o.beginGamesSetup(ctx, cfg); err != nil {
			return nil, err
		}
	}
	existing, err := o.containersByName(ctx)
	if err != nil {
		return nil, err
	}
	opts := o.serviceOptions(cfg, false)
	opts.combineSeed = gamesSetup
	for _, name := range stack.Services {
		spec := serviceSpec(o.manifest, name, ports, opts)
		c, there := existing[spec.Name]
		if there && !needsRecreate(c, spec) {
			if c.State != "running" {
				o.emit("start", name, "running", "Starting "+name)
				if err := o.engine.StartContainer(ctx, spec.Name); err != nil {
					return nil, o.fail("start", name, err)
				}
			}
			continue
		}
		here, err := o.engine.ImageExists(ctx, spec.Image)
		if err != nil {
			return nil, err
		}
		if !here {
			if err := o.engine.PullImage(ctx, spec.Image); err != nil {
				return nil, o.fail("pull", name, err)
			}
		}
		if there {
			err = o.recreate(ctx, spec)
		} else {
			err = o.createAndStart(ctx, spec)
		}
		if err != nil {
			return nil, err
		}
	}
	if err := o.waitHealthy(ctx, ports); err != nil {
		return nil, err
	}
	if gamesSetup {
		if err := o.finishGamesSetup(ctx, cfg); err != nil {
			return nil, err
		}
	}
	// After Hive; a keeper that does not start does not stop the rest.
	o.reconcileKeepers(ctx)
	o.emit("done", "", "done", "Local WorkFort is running")
	return o.status(ctx)
}

func (o *orchestrator) containersByName(ctx context.Context) (map[string]stack.ContainerSummary, error) {
	all, err := o.engine.ListContainers(ctx, stack.LabelLocal, "1")
	if err != nil {
		return nil, err
	}
	out := make(map[string]stack.ContainerSummary, len(all))
	for _, c := range all {
		out[c.Name] = c
	}
	return out, nil
}

// inOrder gives the containers sorted by name.
func inOrder(all map[string]stack.ContainerSummary) []stack.ContainerSummary {
	var out []stack.ContainerSummary
	for _, name := range slices.Sorted(maps.Keys(all)) {
		out = append(out, all[name])
	}
	return out
}

// stop stops every Local WorkFort container: agent workers first, then the
// services, Pylon last.
func (o *orchestrator) stop(ctx context.Context) error {
	all, err := o.containersByName(ctx)
	if err != nil {
		return err
	}
	var services []string
	for _, s := range stack.Services {
		services = append(services, containerName(s))
	}
	order := slices.DeleteFunc(inOrder(all), func(c stack.ContainerSummary) bool { return slices.Contains(services, c.Name) })
	for _, name := range slices.Backward(services) {
		if c, ok := all[name]; ok {
			order = append(order, c)
		}
	}
	for _, c := range order {
		if c.State == "running" || c.State == "restarting" || c.State == "paused" {
			o.emit("stop", "", "running", "Stopping "+c.Name)
			if err := ignoreMissing(o.engine.StopContainer(ctx, c.Name)); err != nil {
				return o.fail("stop", "", err)
			}
		}
	}
	o.emit("stop", "", "done", "Local WorkFort stopped")
	return nil
}

func (o *orchestrator) status(ctx context.Context) (*Status, error) {
	cfg, err := o.paths.LoadConfig()
	if err != nil {
		return nil, err
	}
	fort, err := o.loadFort()
	if err != nil {
		return nil, err
	}
	all, err := o.containersByName(ctx)
	if err != nil {
		return nil, err
	}
	st := &Status{Fort: fort, Keepers: o.keeperStatuses(all), Others: []stack.ContainerSummary{}}
	if cfg != nil {
		st.Initialized = cfg.Initialized
		st.PortBase = &cfg.PortBase
		st.PylonURL = ptr(pylonURL(o.manifest, hostPorts{cfg.PortBase}))
	}
	var ours []string
	for _, name := range stack.Services {
		s := svc(o.manifest, name)
		service := ServiceStatus{Name: name, Container: containerName(name), State: stateOf(all, containerName(name))}
		if cfg != nil {
			url := hostPorts{cfg.PortBase}.url(s)
			service.URL = &url
			service.Healthy = service.State == "running" && o.healthy(ctx, url+s.HealthPath)
		}
		st.Services = append(st.Services, service)
		ours = append(ours, service.Container)
	}
	for _, k := range st.Keepers {
		ours = append(ours, k.Container)
	}
	for _, c := range inOrder(all) {
		if !slices.Contains(ours, c.Name) {
			st.Others = append(st.Others, c)
		}
	}
	return st, nil
}

// loadFort is nil before the setup is complete.
func (o *orchestrator) loadFort() (*stack.LocalFortEntry, error) {
	var fort stack.LocalFortEntry
	if found, err := o.paths.Read(o.paths.Fort(), &fort); err != nil || !found {
		return nil, err
	}
	return &fort, nil
}

func stateOf(all map[string]stack.ContainerSummary, container string) string {
	if c, ok := all[container]; ok {
		return c.State
	}
	return "missing"
}

// logs gives the last tail log lines of a service (pylon, …) or another Local
// WorkFort container (workfort-…).
func (o *orchestrator) logs(ctx context.Context, service string, tail int) (string, error) {
	name := service
	if slices.Contains(stack.Services, service) {
		name = containerName(service)
	} else {
		all, err := o.containersByName(ctx)
		if err != nil {
			return "", err
		}
		if _, ok := all[service]; !ok {
			return "", fmt.Errorf("%s is not a Local WorkFort container", service)
		}
	}
	return o.engine.Logs(ctx, name, min(max(tail, 1), 10_000))
}

// removeResources removes every container and volume with our label, and the network.
func (o *orchestrator) removeResources(ctx context.Context) error {
	containers, err := o.engine.ListContainers(ctx, stack.LabelLocal, "1")
	if err != nil {
		return err
	}
	for _, c := range containers {
		o.emit("reset", "", "running", "Removing "+c.Name)
		if err := ignoreMissing(o.engine.RemoveContainer(ctx, c.Name)); err != nil {
			return err
		}
	}
	volumes, err := o.engine.ListVolumes(ctx, stack.LabelLocal, "1")
	if err != nil {
		return err
	}
	for _, v := range volumes {
		if err := ignoreMissing(o.engine.RemoveVolume(ctx, v)); err != nil {
			return err
		}
	}
	there, err := o.engine.NetworkExists(ctx, stack.Network)
	if err != nil || !there {
		return err
	}
	return ignoreMissing(o.engine.RemoveNetwork(ctx, stack.Network))
}

var errConfirmReset = errors.New("resetting Local WorkFort deletes all of its data; confirm to continue")

// reset deletes the Local WorkFort: containers, volumes, network, local state
// and the stored secrets. forgetApps removes the records and secrets of App
// Store apps; their containers and volumes went with the sweep.
func (o *orchestrator) reset(ctx context.Context, confirm bool, forgetApps func() error) error {
	if !confirm {
		return errConfirmReset
	}
	if err := o.removeResources(ctx); err != nil {
		return o.fail("reset", "", err)
	}
	for _, path := range []string{o.paths.Config(), o.paths.Fort(), o.paths.Wizard(), o.paths.StackChannel()} {
		if err := o.paths.Remove(path); err != nil {
			return err
		}
	}
	keys := []string{stack.OIDCClientSecretKey(stack.LocalFortID)}
	for _, k := range stack.Keepers {
		keys = append(keys, stack.KeeperKeyName(k))
	}
	for _, k := range keys {
		if err := o.secrets.Delete(k); err != nil {
			return o.fail("reset", "", err)
		}
	}
	if err := forgetApps(); err != nil {
		return o.fail("reset", "", err)
	}
	// The keepers' share folders; links are removed, never followed.
	if err := o.removeKeeperDirs(ctx); err != nil {
		return o.fail("reset", "", err)
	}
	o.emit("reset", "", "done", "Local WorkFort was removed")
	return nil
}
