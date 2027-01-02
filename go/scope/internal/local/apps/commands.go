// SPDX-License-Identifier: Apache-2.0

// Package apps runs what comes on top of the Local WorkFort stack, when the user
// asks for it: catalog apps, the vendor CLIs, games in a browser, the onboarding
// agent and the scan for model servers.
package apps

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/local/stack"
)

// Commands are what the page may call.
var Commands = []string{
	"local_games",
	"local_open_game",
	"local_download_tools",
	"local_tools_status",
	"local_bootstrap_onboarding_agent",
	"local_scan_llm_servers",
	"local_app_oidc_context",
	"local_app_install",
	"local_app_list",
	"local_app_status",
	"local_app_start",
	"local_app_stop",
	"local_app_logs",
	"local_app_uninstall",
}

// gameListenPort is Pylon's port for games, inside its container.
const gameListenPort = 17000

const defaultHostAlias = "host.docker.internal"

var (
	errNotInitialized = errors.New("Local WorkFort is not initialized")
	errNoGames        = errors.New("Local WorkFort isn't set up for games")
)

// Options are what the package needs from the rest of the app. All but HTTP are
// required.
type Options struct {
	Paths stack.LocalPaths
	// Engine connects to the engine at endpoint; with "" to the one that Local
	// WorkFort was set up on, and fails when none was chosen.
	Engine func(ctx context.Context, endpoint string) (stack.Engine, error)
	// Manifest is the one the stack runs, with the applied update channel.
	Manifest func() *stack.Manifest
	// Lock waits for the lock of Local WorkFort's lifecycle operations, one at a
	// time in the whole app, and returns how to release it.
	Lock func(ctx context.Context) (unlock func(), err error)
	// NetworkRuntime writes the saved proxy and certificate settings to engine for
	// helper containers.
	NetworkRuntime func(ctx context.Context, engine stack.Engine) (stack.NetworkRuntime, error)
	// Bearer gives a fresh token of the user signed in to Local WorkFort.
	Bearer func(ctx context.Context) (string, error)
	// GamesSupported says whether the Pylon and Combine of a manifest open games.
	GamesSupported func(m *stack.Manifest) bool
	// OpenURL opens an address in the default browser.
	OpenURL func(address string) error
	// HTTP calls services on this computer. Default: a client of its own.
	HTTP *http.Client
}

// Service answers the commands.
type Service struct {
	o Options
	// For tests.
	browsers                    func(ctx context.Context) installedBrowsers
	openIn                      func(ctx context.Context, id, address string) error
	targets                     []scanTarget
	readyTimeout, readyInterval time.Duration
}

// New touches nothing outside the app: engines, ports and model servers are only
// looked at when the user asks.
func New(o Options) *Service {
	if o.HTTP == nil {
		o.HTTP = &http.Client{}
	}
	return &Service{
		o:             o,
		browsers:      systemBrowsers,
		openIn:        openInBrowser,
		targets:       defaultTargets,
		readyTimeout:  180 * time.Second,
		readyInterval: 2 * time.Second,
	}
}

// Invoke runs a command of the page.
func (s *Service) Invoke(ctx context.Context, command string, args json.RawMessage) (any, error) {
	switch command {
	case "local_games":
		return s.games(ctx)
	case "local_open_game":
		var a struct {
			URL     string  `json:"url"`
			Browser *string `json:"browser"`
		}
		if err := decodeArgs(args, &a); err != nil {
			return nil, err
		}
		return nil, s.openGame(ctx, a.URL, a.Browser)
	case "local_download_tools":
		var a struct {
			Tools          []string `json:"tools"`
			Kind           *string  `json:"kind"`
			EngineEndpoint string   `json:"engineEndpoint"`
		}
		if err := decodeArgs(args, &a); err != nil {
			return nil, err
		}
		return s.downloadTools(ctx, a.Tools, a.Kind, a.EngineEndpoint)
	case "local_tools_status":
		var a struct {
			EngineEndpoint string `json:"engineEndpoint"`
		}
		if err := decodeArgs(args, &a); err != nil {
			return nil, err
		}
		engine, err := s.engine(ctx, a.EngineEndpoint)
		if err != nil {
			return nil, err
		}
		return ReadToolsStatus(ctx, engine, s.o.Manifest())
	case "local_bootstrap_onboarding_agent":
		var a struct {
			Profile *AgentProfile `json:"profile"`
		}
		if err := decodeArgs(args, &a); err != nil {
			return nil, err
		}
		return s.bootstrapOnboarding(ctx, a.Profile)
	case "local_scan_llm_servers":
		var a struct {
			HostAlias string `json:"hostAlias"`
		}
		if err := decodeArgs(args, &a); err != nil {
			return nil, err
		}
		return scan(ctx, s.o.HTTP, "127.0.0.1", s.targets, s.hostAlias(a.HostAlias)), nil
	case "local_app_oidc_context":
		return s.oidcContext()
	case "local_app_install":
		var a struct {
			Spec   *AppInstallSpec   `json:"spec"`
			Inputs *AppInstallInputs `json:"inputs"`
			Source string            `json:"source"`
		}
		if err := decodeArgs(args, &a); err != nil {
			return nil, err
		}
		if a.Spec == nil || a.Inputs == nil {
			return nil, errors.New("the app or its settings are missing")
		}
		return s.installApp(ctx, a.Spec, *a.Inputs, a.Source)
	case "local_app_list":
		if cfg, err := s.o.Paths.LoadConfig(); err != nil {
			return nil, err
		} else if cfg == nil {
			return []AppStatus{}, nil
		}
		m, err := s.manager(ctx)
		if err != nil {
			return nil, err
		}
		return m.list(ctx)
	}
	return s.invokeApp(ctx, command, args)
}

// invokeApp runs a command on one installed app.
func (s *Service) invokeApp(ctx context.Context, command string, args json.RawMessage) (any, error) {
	var a struct {
		Name       string `json:"name"`
		Tail       *int   `json:"tail"`
		RemoveData *bool  `json:"removeData"`
	}
	if err := decodeArgs(args, &a); err != nil {
		return nil, err
	}
	switch command {
	case "local_app_start", "local_app_stop", "local_app_uninstall":
		unlock, err := s.o.Lock(ctx)
		if err != nil {
			return nil, err
		}
		defer unlock()
	case "local_app_status", "local_app_logs":
	default:
		return nil, fmt.Errorf("unknown command %s", command)
	}
	m, err := s.manager(ctx)
	if err != nil {
		return nil, err
	}
	switch command {
	case "local_app_start":
		return m.start(ctx, a.Name)
	case "local_app_stop":
		return m.stop(ctx, a.Name)
	case "local_app_status":
		return m.status(ctx, a.Name)
	case "local_app_logs":
		tail := 500
		if a.Tail != nil {
			tail = *a.Tail
		}
		return m.logs(ctx, a.Name, tail)
	}
	// Never guessed: it decides whether the app's data is deleted.
	if a.RemoveData == nil {
		return nil, errors.New("say whether to delete the app's data too")
	}
	return nil, m.uninstall(ctx, a.Name, *a.RemoveData)
}

func (s *Service) engine(ctx context.Context, endpoint string) (stack.Engine, error) {
	return s.o.Engine(ctx, strings.TrimSpace(endpoint))
}

func (s *Service) manager(ctx context.Context) (*manager, error) {
	engine, err := s.engine(ctx, "")
	if err != nil {
		return nil, err
	}
	return &manager{
		engine:        engine,
		paths:         s.o.Paths,
		secrets:       s.o.Paths.Secrets(),
		readyTimeout:  s.readyTimeout,
		readyInterval: s.readyInterval,
	}, nil
}

func (s *Service) initialized() (*stack.LocalConfig, error) {
	cfg, err := s.o.Paths.LoadConfig()
	if err != nil {
		return nil, err
	}
	if cfg == nil || !cfg.Initialized {
		return nil, errNotInitialized
	}
	return cfg, nil
}

// serviceURL is where a core service listens on this computer.
func (s *Service) serviceURL(cfg *stack.LocalConfig, service string) (string, error) {
	spec := s.o.Manifest().Service(service)
	if spec == nil {
		return "", fmt.Errorf("no %s in the manifest", service)
	}
	return fmt.Sprintf("http://127.0.0.1:%d", int(cfg.PortBase)+int(spec.HTTP().HostOffset)), nil
}

func (s *Service) oidcContext() (*OidcContext, error) {
	if _, err := s.initialized(); err != nil {
		return nil, err
	}
	var fort stack.LocalFortEntry
	found, err := s.o.Paths.Read(s.o.Paths.Fort(), &fort)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, errNotInitialized
	}
	pylon := s.o.Manifest().Service("pylon")
	if pylon == nil {
		return nil, errors.New("no pylon in the manifest")
	}
	c := oidcContext(fort.IssuerURL, pylon.HTTP().Container)
	return &c, nil
}

// installApp installs an app of the catalog source with the ID source.
func (s *Service) installApp(ctx context.Context, spec *AppInstallSpec, inputs AppInstallInputs, source string) (*InstallResult, error) {
	if err := validateSpec(spec); err != nil {
		return nil, err
	}
	cfg, err := s.initialized()
	if err != nil {
		return nil, err
	}
	oidc, err := s.oidcContext()
	if err != nil {
		return nil, err
	}
	pylon, err := s.serviceURL(cfg, "pylon")
	if err != nil {
		return nil, err
	}
	token, err := s.o.Bearer(ctx)
	if err != nil {
		return nil, err
	}
	unlock, err := s.o.Lock(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()
	catalog, err := approvedSource(ctx, s.o.HTTP, pylon, token, source)
	if err != nil {
		return nil, err
	}
	if catalog != "" {
		if err := notPaused(ctx, s.o.HTTP, catalog, spec.Name); err != nil {
			return nil, err
		}
	}
	m, err := s.manager(ctx)
	if err != nil {
		return nil, err
	}
	return m.install(ctx, spec, inputs, *oidc, pylonProbe(s.o.HTTP, pylon, token))
}

func (s *Service) bootstrapOnboarding(ctx context.Context, profile *AgentProfile) (*OnboardingAgent, error) {
	unlock, err := s.o.Lock(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()
	cfg, err := s.initialized()
	if err != nil {
		return nil, err
	}
	base, err := s.serviceURL(cfg, "hive")
	if err != nil {
		return nil, err
	}
	token, err := s.o.Bearer(ctx)
	if err != nil {
		return nil, err
	}
	return bootstrapOnboarding(ctx, s.o.HTTP, base, token, profile)
}

// downloadTools takes explicit tools, a provider kind, or both.
func (s *Service) downloadTools(ctx context.Context, tools []string, kind *string, endpoint string) (*ToolsRun, error) {
	if kind != nil {
		forKind, ok := toolsByKind[*kind]
		if !ok {
			return nil, fmt.Errorf("unknown provider kind %s", *kind)
		}
		tools = append(tools, forKind...)
	}
	// Before the network settings are written: a refused list changes nothing.
	tools, err := normalizeTools(tools)
	if err != nil {
		return nil, err
	}
	engine, err := s.engine(ctx, endpoint)
	if err != nil {
		return nil, err
	}
	net, err := s.o.NetworkRuntime(ctx, engine)
	if err != nil {
		return nil, err
	}
	return DownloadTools(ctx, engine, s.o.Manifest(), tools, net)
}

// hostAlias is how containers reach this computer.
func (s *Service) hostAlias(given string) string {
	if strings.TrimSpace(given) != "" {
		return given
	}
	if cfg, err := s.o.Paths.LoadConfig(); err == nil && cfg != nil {
		return cfg.HostAlias
	}
	return defaultHostAlias
}

// LocalGames is what the shell needs to know before it offers Play.
type LocalGames struct {
	// Ready: games can open, the versions support it and the setup is complete.
	Ready bool    `json:"ready"`
	Port  *uint16 `json:"port"`
	// ListenPort is Pylon's side of the port, which a game's route names.
	ListenPort uint16    `json:"listen_port"`
	Browsers   []Browser `json:"browsers"`
	// DefaultBrowser is null if it is none of Browsers.
	DefaultBrowser *string `json:"default_browser"`
}

// gamePort is the game port of an install that is ready for games, else nil.
func (s *Service) gamePort() (*uint16, error) {
	cfg, err := s.o.Paths.LoadConfig()
	if err != nil || cfg == nil || !cfg.Initialized || !cfg.AppGateway || !s.o.GamesSupported(s.o.Manifest()) {
		return nil, err
	}
	return cfg.GamePort, nil
}

func (s *Service) games(ctx context.Context) (*LocalGames, error) {
	port, err := s.gamePort()
	if err != nil {
		return nil, err
	}
	g := &LocalGames{Ready: port != nil, Port: port, ListenPort: gameListenPort, Browsers: []Browser{}}
	if g.Ready {
		found := s.browsers(ctx)
		g.Browsers = found.browsers
		if found.defaultID != "" {
			g.DefaultBrowser = &found.defaultID
		}
	}
	return g, nil
}

// openGame opens the address of a game or a browser check in browser, an ID from
// local_games, or in the default browser. Never in the app's own window. The
// address can hold a single-use ticket: it is never logged.
func (s *Service) openGame(ctx context.Context, address string, browser *string) error {
	port, err := s.gamePort()
	if err != nil {
		return err
	}
	if port == nil {
		return errNoGames
	}
	if !isGameURL(address, *port) {
		return errors.New("this isn't the address of a game")
	}
	if browser != nil {
		return s.openIn(ctx, *browser, address)
	}
	// The opener's error may quote the address, so it isn't passed on.
	if s.o.OpenURL(address) != nil {
		return errors.New("the default browser could not be opened")
	}
	return nil
}

// isGameURL accepts the address of a game or a browser check: http, one label
// under localhost, on the game port. The browser gets the very text, so what a
// browser could read in another way than we do is refused.
func isGameURL(raw string, port uint16) bool {
	for i := 0; i < len(raw); i++ {
		if c := raw[i]; c <= ' ' || c >= 0x7f || strings.IndexByte("\\\"<>`", c) >= 0 {
			return false
		}
	}
	u, err := url.Parse(raw)
	if err != nil || !strings.HasPrefix(raw, "http://") || u.User != nil || u.Port() != strconv.Itoa(int(port)) {
		return false
	}
	label, ok := strings.CutSuffix(strings.ToLower(u.Hostname()), ".localhost")
	inLabel := func(c byte) bool { return isLowerAlnum(c) || c == '-' || c == '_' }
	return ok && allBytes(label, inLabel, inLabel)
}
