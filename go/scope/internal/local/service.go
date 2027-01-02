// SPDX-License-Identifier: Apache-2.0

// Package local is the lifecycle of Local WorkFort, the WorkFort services on the
// user's own Docker or Podman: setup, start, stop, status, logs, reset, updates,
// the sign-in keepers and the company network settings.
//
// Nothing here runs at app start: engines and ports are only looked at by the
// commands, when the user asks. The Rust desktop app shares the files, secrets,
// containers and labels, so either app can go on with the other's install.
package local

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
)

const (
	engineInfoTimeout = 5 * time.Second
	channelTimeout    = 10 * time.Second
	QuitTimeout       = 60 * time.Second
	// maxChannel bounds the update channel document.
	maxChannel = 1 << 20
)

// Commands are what the page may call.
var Commands = []string{
	"local_preflight", "local_init", "local_start", "local_stop", "local_status", "local_logs", "local_reset",
	"get_local_stack_updates", "apply_local_stack_updates",
	"local_get_network_config", "local_apply_network_config",
	"local_wizard_state_get", "local_wizard_state_set", "local_quit_policy_get", "local_quit_policy_set",
}

// Options are what the Local WorkFort needs from the rest of the app. All but
// HTTP and Connect are required.
type Options struct {
	Paths stack.LocalPaths
	// HTTP asks the services on the loopback ports and reads the update channel.
	HTTP *http.Client
	// Connect opens an engine; stack.Connect when nil.
	Connect func(endpoint string) (stack.Engine, error)
	// Emit sends an event to the page.
	Emit func(event string, detail any)

	// SaveSignIn registers the new fort for sign-in (issuer, client, redirect).
	SaveSignIn func(ctx context.Context, fort stack.LocalFortEntry) error
	// ClearSession forgets the local fort's stored session, its tokens and its
	// discovered services: a reset deletes the Pylon that signed them, so a new
	// setup on the same port must not use them again.
	ClearSession func(ctx context.Context)
	// Bearer gives a fresh OIDC token of the user of fort, or an error that says
	// to sign in.
	Bearer func(ctx context.Context, fort string) (string, error)

	// ForgetApps removes the records and secrets of App Store apps at a reset.
	ForgetApps func(paths stack.LocalPaths, secrets *stack.SecretStore) error
	// ReadTools gives the result of the last run of the tools updater without
	// running it: no tools and ok when it never ran.
	ReadTools func(ctx context.Context, engine stack.Engine, m *stack.Manifest) (tools []Tool, ok bool, err error)
	// DownloadTools runs the tools updater once.
	DownloadTools func(ctx context.Context, engine stack.Engine, m *stack.Manifest, tools []string, net stack.NetworkRuntime) (exitCode int64, ok bool, err error)
	// RestartAgent restarts a persistent agent, so that it gets a container of
	// the new image. A warning is a message for the user.
	RestartAgent func(ctx context.Context, agent string) (asleep bool, warning string)
}

// Service is the Local WorkFort of this app.
type Service struct {
	opts Options
	base *stack.Manifest
	// op is held by one lifecycle operation at a time.
	op             chan struct{}
	background     sync.WaitGroup
	loopback       loopback
	healthTimeout  time.Duration
	healthInterval time.Duration
}

// New touches nothing outside this process.
func New(opts Options) (*Service, error) {
	if opts.Emit == nil || opts.SaveSignIn == nil || opts.ClearSession == nil || opts.Bearer == nil ||
		opts.ForgetApps == nil || opts.ReadTools == nil || opts.DownloadTools == nil || opts.RestartAgent == nil {
		return nil, errors.New("local: an option is missing")
	}
	if opts.HTTP == nil {
		opts.HTTP = &http.Client{Timeout: 30 * time.Second}
	}
	if opts.Connect == nil {
		opts.Connect = func(endpoint string) (stack.Engine, error) {
			e, err := stack.Connect(endpoint)
			if err != nil {
				return nil, err
			}
			return e, nil
		}
	}
	return &Service{
		opts: opts, base: stack.Embedded(), op: make(chan struct{}, 1), loopback: systemLoopback{},
		healthTimeout: 180 * time.Second, healthInterval: time.Second,
	}, nil
}

// Lock waits for its turn to change the Local WorkFort. The app store takes it
// too: one operation at a time.
func (s *Service) Lock(ctx context.Context) (unlock func(), err error) {
	select {
	case s.op <- struct{}{}:
		return sync.OnceFunc(func() { <-s.op }), nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Config is nil before the first setup.
func (s *Service) Config() (*stack.LocalConfig, error) { return s.opts.Paths.LoadConfig() }

// Manifest is what the stack runs: this build's pins plus the update channel
// applied by the last stack update. Not to be changed.
func (s *Service) Manifest() *stack.Manifest { return effectiveManifest(s.base, s.opts.Paths) }

// Engine connects to the engine at endpoint, or for "" to the one Local WorkFort
// was set up on.
func (s *Service) Engine(_ context.Context, endpoint string) (stack.Engine, error) {
	_, e, err := s.connect(endpoint)
	return e, err
}

// connect also gives the endpoint that it chose.
func (s *Service) connect(endpoint string) (string, stack.Engine, error) {
	endpoint = strings.TrimSpace(endpoint)
	if endpoint == "" {
		cfg, err := s.Config()
		if err != nil {
			return "", nil, err
		}
		if cfg == nil {
			return "", nil, errors.New("no container engine was chosen; run the preflight check first")
		}
		endpoint = cfg.EngineEndpoint
	}
	e, err := s.opts.Connect(endpoint)
	return endpoint, e, err
}

// Running says whether every service container of an initialized Local WorkFort runs.
func (s *Service) Running(ctx context.Context) (bool, error) {
	cfg, err := s.Config()
	if err != nil || cfg == nil || !cfg.Initialized {
		return false, err
	}
	_, engine, err := s.connect("")
	if err != nil {
		return false, err
	}
	all, err := s.orchestrator(engine, s.Manifest(), stack.BootProgressEvent).containersByName(ctx)
	if err != nil {
		return false, err
	}
	return !slices.ContainsFunc(stack.Services, func(name string) bool {
		return stateOf(all, containerName(name)) != "running"
	}), nil
}

// ServiceURL is the loopback address of a service, e.g. "hive".
func (s *Service) ServiceURL(service string) (string, error) {
	cfg, err := s.Config()
	if err != nil {
		return "", err
	}
	if cfg == nil {
		return "", errNotInitialized
	}
	spec := s.base.Service(service)
	if spec == nil {
		return "", fmt.Errorf("%s is not a service of Local WorkFort", service)
	}
	return hostPorts{cfg.PortBase}.url(spec), nil
}

// NetworkRuntime writes the saved proxy and certificate settings to the volume
// that helper containers mount, and says how.
func (s *Service) NetworkRuntime(ctx context.Context, engine stack.Engine) (stack.NetworkRuntime, error) {
	cfg, err := stack.LoadNetworkConfig(s.opts.Paths.Secrets())
	if err != nil {
		return stack.NetworkRuntime{}, err
	}
	image := s.Manifest().Adjutant.ToolsUpdater.Reference()
	if len(stack.RuntimeFiles(cfg)) > 0 {
		here, err := engine.ImageExists(ctx, image)
		if err == nil && !here {
			err = engine.PullImage(ctx, image)
		}
		if err != nil {
			return stack.NetworkRuntime{}, err
		}
	}
	return stack.WriteRuntime(ctx, engine, image, cfg)
}

func (s *Service) helpers() helpers {
	return helpers{s.opts.ReadTools, s.opts.DownloadTools, s.opts.RestartAgent}
}

func (s *Service) orchestrator(engine stack.Engine, m *stack.Manifest, event string) *orchestrator {
	return &orchestrator{
		engine: engine, manifest: m, paths: s.opts.Paths, secrets: s.opts.Paths.Secrets(),
		healthy: httpHealthy(s.opts.HTTP), loopback: s.loopback,
		progress:      func(p Progress) { s.opts.Emit(event, p) },
		platform:      stack.CurrentPlatform(),
		healthTimeout: s.healthTimeout, healthInterval: s.healthInterval,
	}
}

// current is the orchestrator of the install.
func (s *Service) current(endpoint string) (*orchestrator, error) {
	_, engine, err := s.connect(endpoint)
	if err != nil {
		return nil, err
	}
	return s.orchestrator(engine, s.Manifest(), stack.BootProgressEvent), nil
}

// Invoke runs a command of the page. What changes the Local WorkFort goes on
// when the page that asked is gone: half a setup or update helps nobody.
func (s *Service) Invoke(ctx context.Context, command string, args json.RawMessage) (any, error) {
	lasting := context.WithoutCancel(ctx)
	switch command {
	case "local_preflight":
		return invoke(command, args, func(a struct{ EngineEndpoint string }) (any, error) {
			return s.preflight(ctx, a.EngineEndpoint)
		})
	case "local_init":
		return invoke(command, args, func(a initArgs) (any, error) { return s.init(lasting, a) })
	case "local_start":
		return s.locked(lasting, "", func(o *orchestrator) (any, error) { return o.start(lasting) })
	case "local_stop":
		return s.locked(lasting, "", func(o *orchestrator) (any, error) { return nil, o.stop(lasting) })
	case "local_status":
		return s.status(ctx)
	case "local_logs":
		return invoke(command, args, func(a struct {
			Service string
			Tail    *uint32
		}) (any, error) {
			o, err := s.current("")
			if err != nil {
				return nil, err
			}
			tail := 500
			if a.Tail != nil {
				tail = int(min(*a.Tail, 10_000))
			}
			return o.logs(ctx, a.Service, tail)
		})
	case "local_reset":
		return invoke(command, args, func(a struct {
			Confirm        bool
			EngineEndpoint string
		}) (any, error) {
			return nil, s.reset(lasting, a.Confirm, a.EngineEndpoint)
		})
	case "get_local_stack_updates":
		return s.updates(ctx)
	case "apply_local_stack_updates":
		return invoke(command, args, func(a struct{ AllowActiveWorkers bool }) (any, error) {
			return s.applyUpdates(lasting, a.AllowActiveWorkers)
		})
	case "local_get_network_config":
		cfg, err := stack.LoadNetworkConfig(s.opts.Paths.Secrets())
		if err != nil {
			return nil, err
		}
		return cfg.View(), nil
	case "local_apply_network_config":
		return invoke(command, args, func(a networkArgs) (any, error) { return s.applyNetwork(lasting, a) })
	case "local_wizard_state_get":
		state, err := s.opts.Paths.WizardGet()
		if err != nil || state == nil {
			return nil, err
		}
		return state, nil
	case "local_wizard_state_set":
		return invoke(command, args, func(a struct{ State json.RawMessage }) (any, error) {
			if a.State == nil {
				return nil, badArgs(command)
			}
			return nil, s.opts.Paths.WizardSet(a.State)
		})
	case "local_quit_policy_get":
		return s.opts.Paths.QuitPolicyGet()
	case "local_quit_policy_set":
		return invoke(command, args, func(a struct{ StopOnQuit *bool }) (any, error) {
			if a.StopOnQuit == nil {
				return nil, badArgs(command)
			}
			return nil, s.opts.Paths.QuitPolicySet(stack.QuitPolicy{StopOnQuit: *a.StopOnQuit})
		})
	}
	return nil, fmt.Errorf("unknown command %s", command)
}

func badArgs(command string) error { return fmt.Errorf("the arguments of %s are not valid", command) }

// invoke decodes args for run. Arguments can hold a proxy password, so an error
// says nothing about them.
func invoke[A any](command string, args json.RawMessage, run func(A) (any, error)) (any, error) {
	var a A
	if len(args) > 0 && json.Unmarshal(args, &a) != nil {
		return nil, badArgs(command)
	}
	return run(a)
}

func (s *Service) locked(ctx context.Context, endpoint string, run func(*orchestrator) (any, error)) (any, error) {
	unlock, err := s.Lock(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()
	o, err := s.current(endpoint)
	if err != nil {
		return nil, err
	}
	return run(o)
}

func engineInfo(ctx context.Context, e stack.Engine) (stack.EngineInfo, error) {
	ctx, cancel := context.WithTimeout(ctx, engineInfoTimeout)
	defer cancel()
	info, err := e.Info(ctx)
	if err != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return info, errNoAnswer
	}
	return info, err
}

var errNoAnswer = errors.New("no answer")

func (s *Service) preflight(ctx context.Context, endpoint string) (*stack.PreflightReport, error) {
	cfg, err := s.Config()
	if err != nil {
		return nil, err
	}
	env := stack.CurrentHostEnv()
	var candidates []stack.EndpointCandidate
	if e := strings.TrimSpace(endpoint); e != "" {
		candidates = append(candidates, stack.EndpointCandidate{Endpoint: e, Source: "chosen"})
	} else if cfg != nil {
		candidates = append(candidates, stack.EndpointCandidate{Endpoint: cfg.EngineEndpoint, Source: "Local WorkFort"})
	}
	candidates = append(candidates, stack.CandidateEndpoints(stack.CurrentPlatform(), env)...)

	in := stack.PreflightInput{EnginesTried: []stack.EngineProbe{}, PortSpec: s.base.PortBlock, Env: env}
	for _, c := range candidates {
		tried := slices.ContainsFunc(in.EnginesTried, func(t stack.EngineProbe) bool { return t.Endpoint == c.Endpoint })
		if tried || !stack.EndpointMayExist(c.Endpoint) {
			continue
		}
		engine, err := s.opts.Connect(c.Endpoint)
		if err == nil {
			_, err = engineInfo(ctx, engine)
		}
		if err == nil {
			in.EnginesTried = append(in.EnginesTried, stack.EngineProbe{Endpoint: c.Endpoint, Source: c.Source, OK: true})
			in.Engine, in.Endpoint = engine, c.Endpoint
			break
		}
		in.EnginesTried = append(in.EnginesTried, stack.EngineProbe{Endpoint: c.Endpoint, Source: c.Source, Error: err.Error()})
	}
	if cfg != nil {
		in.FrozenBase, in.Initialized = &cfg.PortBase, cfg.Initialized
	}
	// The folder may not be there yet; its nearest parent is on the same disk.
	for dir := s.opts.Paths.Dir; ; dir = filepath.Dir(dir) {
		if _, err := os.Stat(dir); err == nil {
			if free, err := stack.DiskFree(dir); err == nil {
				in.DiskFree = &free
			}
			break
		}
		if dir == filepath.Dir(dir) {
			break
		}
	}
	report := stack.BuildReport(ctx, in)
	return &report, nil
}

type initArgs struct {
	EngineEndpoint *string
	PortBase       *uint16
	UserName       string
	DisplayName    string
	MaxWorkers     *uint32
}

func (s *Service) init(ctx context.Context, a initArgs) (any, error) {
	if a.EngineEndpoint == nil || a.PortBase == nil {
		return nil, badArgs("local_init")
	}
	unlock, err := s.Lock(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()
	endpoint, engine, err := s.connect(*a.EngineEndpoint)
	if err != nil {
		return nil, err
	}
	info, err := engineInfo(ctx, engine)
	if errors.Is(err, errNoAnswer) {
		return nil, errors.New("the container engine did not answer")
	}
	if err != nil {
		return nil, err
	}
	// The block must still be free right before it is frozen.
	if _, err := stack.SelectPortBlock(s.base.PortBlock, a.PortBase, stack.LoopbackPortFree); err != nil {
		return nil, err
	}
	user := localUser{name: strings.TrimSpace(a.UserName), displayName: a.DisplayName}
	if user.name == "" {
		user.name = defaultUser()
	}
	fort, err := s.orchestrator(engine, s.Manifest(), stack.BootProgressEvent).init(ctx, stack.LocalConfig{
		EngineEndpoint: endpoint, EngineFlavor: info.Flavor, PortBase: *a.PortBase,
		HostAlias: stack.HostAlias(info.Flavor), MaxWorkers: a.MaxWorkers,
	}, user)
	if err != nil {
		return nil, err
	}
	if err := s.opts.SaveSignIn(ctx, *fort); err != nil {
		return nil, err
	}
	return fort, nil
}

func defaultUser() string {
	for _, k := range []string{"USER", "USERNAME"} {
		if name, ok := os.LookupEnv(k); ok {
			return name
		}
	}
	return "workfort"
}

func (s *Service) status(ctx context.Context) (*Status, error) {
	cfg, err := s.Config()
	if err != nil {
		return nil, err
	}
	if cfg == nil {
		// Not set up: answer without contacting any engine.
		return &Status{Services: []ServiceStatus{}, Keepers: []KeeperStatus{}, Others: []stack.ContainerSummary{}}, nil
	}
	o, err := s.current("")
	if err != nil {
		return nil, err
	}
	return o.status(ctx)
}

func (s *Service) reset(ctx context.Context, confirm bool, endpoint string) error {
	if !confirm {
		return errConfirmReset
	}
	_, err := s.locked(ctx, endpoint, func(o *orchestrator) (any, error) {
		return nil, o.reset(ctx, confirm, func() error { return s.opts.ForgetApps(o.paths, o.secrets) })
	})
	if err == nil {
		s.opts.ClearSession(ctx)
	}
	return err
}

// updateTarget is Manifest, or this build's pins with a freshly read update
// channel when the manifest names one.
func (s *Service) updateTarget(ctx context.Context) (*stack.Manifest, ChannelReport, *stack.ChannelManifest) {
	report := ChannelReport{Applied: []string{}}
	url := strings.TrimSpace(deref(s.base.UpdateChannel))
	if url == "" {
		return s.Manifest(), report, nil
	}
	channel, err := s.fetchChannel(ctx, url)
	if err != nil {
		slog.Warn("Local WorkFort update channel", "error", err)
		report.Error = ptr(err.Error())
		return s.Manifest(), report, nil
	}
	target, applied := s.base.WithChannel(channel)
	report.Applied = applied
	return target, report, channel
}

// fetchChannel reads an update channel document (HTTPS only; it must parse and
// carry the channel schema; WithChannel checks each image).
func (s *Service) fetchChannel(ctx context.Context, url string) (*stack.ChannelManifest, error) {
	if !strings.HasPrefix(url, "https://") {
		return nil, errors.New("the update channel must be an https:// URL")
	}
	ctx, cancel := context.WithTimeout(ctx, channelTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, fmt.Errorf("update channel: %w", err)
	}
	res, err := s.opts.HTTP.Do(req)
	if err != nil {
		return nil, fmt.Errorf("update channel: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return nil, fmt.Errorf("update channel answered %s", res.Status)
	}
	var channel stack.ChannelManifest
	if err := json.NewDecoder(io.LimitReader(res.Body, maxChannel)).Decode(&channel); err != nil {
		return nil, fmt.Errorf("invalid update channel: %w", err)
	}
	if channel.Schema != stack.ChannelSchema {
		return nil, fmt.Errorf("unsupported update channel schema %s", channel.Schema)
	}
	return &channel, nil
}

func (s *Service) updates(ctx context.Context) (*StackUpdates, error) {
	cfg, err := s.Config()
	if err != nil {
		return nil, err
	}
	if cfg == nil || !cfg.Initialized {
		// Not set up: answer without contacting any engine.
		return notInitializedUpdates(), nil
	}
	_, engine, err := s.connect("")
	if err != nil {
		return nil, err
	}
	target, channel, _ := s.updateTarget(ctx)
	return s.orchestrator(engine, target, stack.UpdateProgressEvent).inspect(ctx, s.helpers(), channel)
}

func (s *Service) applyUpdates(ctx context.Context, allowActiveWorkers bool) (*ApplyOutcome, error) {
	unlock, err := s.Lock(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()
	_, engine, err := s.connect("")
	if err != nil {
		return nil, err
	}
	target, channel, fetched := s.updateTarget(ctx)
	net, err := s.NetworkRuntime(ctx, engine)
	if err != nil {
		return nil, err
	}
	out, err := s.orchestrator(engine, target, stack.UpdateProgressEvent).apply(ctx, s.helpers(), net, allowActiveWorkers, channel)
	if err != nil {
		return nil, err
	}
	if out.Status == applyUpdated && fetched != nil {
		// Later starts keep the channel's images.
		if err := s.opts.Paths.Write(s.opts.Paths.StackChannel(), fetched); err != nil {
			return nil, err
		}
	}
	return out, nil
}

type networkArgs struct {
	Config          *stack.NetworkConfig
	Fort            *string
	KeepCredentials bool
}

// NetworkResult answers local_apply_network_config.
type NetworkResult struct {
	Config stack.NetworkConfigView `json:"config"`
	// Pushed is empty when Local WorkFort isn't initialized yet (applied at the next push).
	Pushed []stack.PushResult `json:"pushed"`
}

func (s *Service) applyNetwork(ctx context.Context, a networkArgs) (*NetworkResult, error) {
	if a.Config == nil {
		return nil, badArgs("local_apply_network_config")
	}
	secrets := s.opts.Paths.Secrets()
	// The page never holds a saved password, so it asks to keep the stored one.
	if a.KeepCredentials {
		stored, err := stack.LoadNetworkConfig(secrets)
		if err != nil {
			return nil, err
		}
		a.Config.KeepCredentials(stored)
	}
	if err := stack.SaveNetworkConfig(secrets, *a.Config); err != nil {
		return nil, err
	}
	// A running keeper reads these settings when its container is made. Recreated
	// in the background, under the operation lock, so saving never waits for a
	// long start or update.
	s.background.Go(func() { s.recreateKeepers(ctx) })

	out := &NetworkResult{Config: a.Config.View(), Pushed: []stack.PushResult{}}
	cfg, err := s.Config()
	if err != nil {
		return nil, err
	}
	if cfg == nil || !cfg.Initialized {
		return out, nil
	}
	fort := stack.LocalFortID
	if a.Fort != nil {
		fort = *a.Fort
	}
	// Always from the keychain copy, never from a service's GET answer.
	full, err := stack.LoadNetworkConfig(secrets)
	if err != nil {
		return nil, err
	}
	token, err := s.opts.Bearer(ctx, fort)
	if err != nil {
		for _, name := range []string{"flow", "combine"} {
			out.Pushed = append(out.Pushed, stack.PushResult{Service: name, Error: err.Error()})
		}
		return out, nil
	}
	ports := hostPorts{cfg.PortBase}
	targets := stack.PushTargets(ports.url(svc(s.base, "flow")), ports.url(svc(s.base, "combine")))
	out.Pushed = stack.PushNetworkConfig(ctx, s.opts.HTTP, full, targets, token)
	return out, nil
}

// recreateKeepers makes the sign-in keepers that have a container pick up the
// saved proxy and certificate settings. Does nothing while every keeper is off.
// A keeper that fails is reported through the progress events.
func (s *Service) recreateKeepers(ctx context.Context) {
	unlock, err := s.Lock(ctx)
	if err != nil {
		return
	}
	defer unlock()
	// Checked and read after the lock: the newest saved settings win.
	m := s.Manifest()
	cfg, err := s.Config()
	if err != nil || cfg == nil || !cfg.Initialized ||
		!slices.ContainsFunc(keeperDefs, func(d *keeperDef) bool { return m.KeeperEnabled(d.name) }) {
		return
	}
	_, engine, err := s.connect("")
	if err != nil {
		slog.Warn("sign-in keepers were not restarted for the new network settings", "error", err)
		return
	}
	for _, k := range s.orchestrator(engine, m, stack.BootProgressEvent).recreateKeepersForNetwork(ctx) {
		slog.Info("Local WorkFort network settings changed", "keeper", k.name, "outcome", string(k.outcome))
	}
}

// OnExit stops the containers, only if the user asked for that. It takes up to
// QuitTimeout; call it when the app quits, before the process ends.
func (s *Service) OnExit() {
	policy, err := s.opts.Paths.QuitPolicyGet()
	if err != nil || !policy.StopOnQuit {
		return
	}
	cfg, err := s.Config()
	if err != nil || cfg == nil || !cfg.Initialized {
		return
	}
	o, err := s.current("")
	if err != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), QuitTimeout)
	defer cancel()
	if err := o.stop(ctx); err != nil {
		slog.Warn("stopping Local WorkFort on quit", "error", err)
		return
	}
	slog.Info("Local WorkFort stopped on quit")
}
