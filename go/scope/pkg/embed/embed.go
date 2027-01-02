// SPDX-License-Identifier: Apache-2.0

// Package embed runs the WorkFort application's web server inside another program:
// the shell, its API and its push channel for one fort, as the program scope-server
// serves them.
//
//	mod, err := embed.Start(ctx, embed.Config{
//		Database: "postgres://…",
//		Fort:     embed.Fort{PylonURL: "http://127.0.0.1:17000"},
//	})
//	…
//	http.Handle(mod.Prefix(), mod.Handler())
//	…
//	err = mod.Close(shutdownCtx)
//
// Modules share nothing, so one program can run several. The package reads no flags
// and no configuration from the environment, listens nowhere, and leaves signals and
// the default logger alone. Only the trust in certificates and the proxy for outgoing
// connections are the process's: SSL_CERT_FILE, WORKFORT_CA_BUNDLE and HTTPS_PROXY.
package embed

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"

	"github.com/Work-Fort/Scope/go/scope/internal/discovery"
	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/notify"
	"github.com/Work-Fort/Scope/go/scope/internal/oidc"
	"github.com/Work-Fort/Scope/go/scope/internal/passport"
	"github.com/Work-Fort/Scope/go/scope/internal/proxy"
	"github.com/Work-Fort/Scope/go/scope/internal/server"
	"github.com/Work-Fort/Scope/go/scope/internal/store"
	"github.com/Work-Fort/Scope/go/scope/internal/webdist"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// Fort is the one fort that a module serves.
type Fort struct {
	// Name is the fort's name in addresses (/forts/{name}/api/…); "": "default".
	Name string
	// PylonURL is where the fort's Pylon answers this process.
	PylonURL string
	// PassportURL is the fort's sign-in service, the only one that gets the session
	// cookie. Without it, the one that Pylon names is used.
	PassportURL string
	// Local: look for the services every 10 s instead of every 2 min, and probe Services.
	Local bool
	// Embedded: the shell shows the shared UI that is compiled into it, not the one
	// that the fort's Pylon delivers.
	Embedded bool
	// Services are addresses of services that a Local fort probes directly.
	Services []string
}

// Config is what Start needs.
type Config struct {
	// Database is a postgres:// address, whose role needs its own schema or database,
	// a SQLite path, or ":memory:". Required.
	Database string
	Fort     Fort
	// PublicOrigin is the origin that browsers open the shell at
	// (https://fort.example.com); "": the host that a request was sent to.
	PublicOrigin string
	// Web is the built shell. nil: the one inside the program, which only a build with
	// the tag embed_web has.
	Web fs.FS
	// Logger is for everything that the module logs; nil: slog.Default().
	Logger *slog.Logger

	// Standalone is for the program scope-server alone. Leave it nil.
	Standalone *Standalone
}

// Standalone keeps what scope-server does with the forts of its config.yaml, instead
// of Config.Fort: it stores and lists all of them, and serves the first one that the
// database has. Other programs can't fill it in, as its types are internal.
type Standalone struct {
	Forts []domain.Fort
	// PassportURLs are the configured sign-in services by fort.
	PassportURLs map[string]string
}

// Module is a running web server without a listener.
type Module struct {
	srv *server.Server
	db  *store.DB

	stop context.CancelFunc // ends the background work
	ran  chan struct{}      // closed once it ended

	mu       sync.Mutex      // guards requests.Add against requests.Wait
	open     context.Context // of the requests; ends with Close
	end      context.CancelFunc
	requests sync.WaitGroup
	adapters idle

	drain    sync.Once
	drained  chan struct{} // closed once nothing of the module runs any more
	closeDB  sync.Once
	closeErr error
}

// Start opens the database, brings its schema up to date, stores the fort and starts
// the background work, which goes on until ctx ends or Close is called: the services are
// kept current, and the users' shells and notification streams open. When ctx ends, other
// requests are still answered until Close, so that a server can shut down gracefully;
// either way the module has to be closed. On an error nothing is left running or open.
func Start(ctx context.Context, cfg Config) (*Module, error) {
	if cfg.Web == nil {
		cfg.Web = webdist.FS()
	}
	if err := cfg.validate(); err != nil {
		return nil, err
	}
	log := cfg.Logger
	if log == nil {
		log = slog.Default()
	}
	db, err := store.Open(ctx, cfg.Database)
	if err != nil {
		return nil, fmt.Errorf("failed to open database: %w", err)
	}
	fort, signIn, err := cfg.storeFort(ctx, db, log)
	if err != nil {
		db.Close()
		return nil, err
	}

	m := &Module{db: db, ran: make(chan struct{}), drained: make(chan struct{})}
	verifier, identity, backends := passport.New(), oidc.New(), proxy.New(proxy.DefaultLimits)
	verifier.Log, backends.Log = log, log
	m.adapters.add(verifier, identity, backends)
	auth := server.NewBrowserAuth(server.NewCookieAuth(fort, signIn, verifier), identity)
	options := server.Options{
		Ports: server.Ports{
			Proxy: backends,
			NewDiscovery: func() server.Discovery {
				d := discovery.New()
				d.Log = log
				m.adapters.add(d)
				return d
			},
			Notifications:            func(s domain.Store) server.Subscriber { return &notify.Subscriber{Store: s, Log: log} },
			CeremonyOrigins:          wire.CeremonyOrigins,
			DismissMaintenanceNotice: wire.DismissMaintenanceNotice,
			TokenSettings:            identity.TokenSettings,
			PreviewRequest:           wire.PreviewRequest, Preview: wire.Preview,
		},
		Store: db, Auth: auth, Browser: auth, Fort: fort, Web: cfg.Web,
		PublicOrigin: cfg.PublicOrigin, Log: log,
	}
	if cfg.Standalone == nil {
		// The database may have forts from before the module's was renamed.
		options.OnlyFort = true
		options.List = func(ctx context.Context) (any, error) {
			f, err := db.GetFort(ctx, fort)
			return []domain.Fort{f}, err
		}
	}

	m.srv = server.New(options)
	m.open, m.end = context.WithCancel(context.Background())
	background, stop := context.WithCancel(ctx)
	m.stop = stop
	go func() {
		defer close(m.ran)
		m.srv.Run(background) // returns once the streams' cursors are saved
	}()
	return m, nil
}

func (c *Config) validate() error {
	if strings.TrimSpace(c.Database) == "" {
		return errors.New("embed: Config.Database is required")
	}
	if c.Web == nil {
		return errors.New("embed: Config.Web is required in a program built without the tag embed_web")
	}
	if c.Standalone != nil {
		return nil // scope-server takes its config.yaml as it is
	}
	addresses := [][2]string{{"PublicOrigin", c.PublicOrigin}, {"Fort.PylonURL", c.Fort.PylonURL}, {"Fort.PassportURL", c.Fort.PassportURL}}
	for _, s := range c.Fort.Services {
		if s == "" {
			return errors.New("embed: Config.Fort.Services has an empty address")
		}
		addresses = append(addresses, [2]string{"Fort.Services", s})
	}
	for _, a := range addresses {
		if a[1] == "" {
			continue
		}
		// The error doesn't repeat the address, which may hold a password.
		if u, err := url.Parse(a[1]); err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Host == "" {
			return fmt.Errorf("embed: Config.%s is not an http or https address", a[0])
		}
	}
	return nil
}

// storeFort stores what is configured, and returns the fort to serve with its
// configured sign-in service.
func (c *Config) storeFort(ctx context.Context, db *store.DB, log *slog.Logger) (name, signIn string, err error) {
	if c.Standalone != nil {
		return c.Standalone.store(ctx, db, log)
	}
	f := domain.Fort{Name: c.Fort.Name, Local: c.Fort.Local, Embedded: c.Fort.Embedded, Services: []domain.ServiceConfig{}}
	if f.Name == "" {
		f.Name = "default"
	}
	if c.Fort.PylonURL != "" {
		f.Pylon = &c.Fort.PylonURL
	}
	for _, s := range c.Fort.Services {
		f.Services = append(f.Services, domain.ServiceConfig{URL: s})
	}
	if err := db.UpsertFort(ctx, f); err != nil {
		return "", "", fmt.Errorf("failed to store fort: %w", err)
	}
	return f.Name, strings.TrimRight(c.Fort.PassportURL, "/"), nil
}

func (s *Standalone) store(ctx context.Context, db *store.DB, log *slog.Logger) (name, signIn string, err error) {
	for _, f := range s.Forts {
		if err := db.UpsertFort(ctx, f); err != nil {
			log.Warn("failed to store fort", "fort", f.Name, "error", err)
		}
	}
	forts, err := db.ListForts(ctx)
	if err != nil {
		return "", "", err
	}
	if len(forts) == 0 {
		return "", "", errors.New("no forts configured")
	}
	name = forts[0].Name
	if len(forts) > 1 {
		log.Warn("scope-server supports one fort: using the first", "configured", len(forts), "fort", name)
	}
	return name, s.PassportURLs[name], nil
}

// Name is the module's name among those of its program.
func (m *Module) Name() string { return "scope" }

// Prefix is the path that Handler serves: everything that no other module takes.
func (m *Module) Prefix() string { return "/" }

// Handler is the whole web server, which checks sessions and origins itself. It needs
// the path as it was sent. Close ends its requests and WebSockets, and new ones
// get 503.
func (m *Module) Handler() http.Handler { return http.HandlerFunc(m.serve) }

func (m *Module) serve(w http.ResponseWriter, r *http.Request) {
	m.mu.Lock()
	if m.open.Err() != nil {
		m.mu.Unlock()
		http.Error(w, "shutting down", http.StatusServiceUnavailable)
		return
	}
	m.requests.Add(1)
	m.mu.Unlock()
	defer m.requests.Done()
	// A WebSocket's connection is its handler's: the program's http.Server doesn't end it.
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	defer context.AfterFunc(m.open, cancel)()
	m.srv.ServeHTTP(w, r.WithContext(ctx))
}

// MetricsHandler serves GET /metrics and nothing else, in Prometheus's format. It asks
// for no sign-in, so it belongs on a listener of its own.
func (m *Module) MetricsHandler() http.Handler { return m.srv.MetricsHandler() }

// Close ends the background work and the open requests, waits until the notification
// streams saved how far they came, and closes the database. When ctx ends first, it
// closes the database at once and returns ctx's error. It may be called again.
func (m *Module) Close(ctx context.Context) error {
	m.drain.Do(func() {
		m.stop()
		m.mu.Lock()
		m.end()
		m.mu.Unlock()
		go func() {
			defer close(m.drained)
			<-m.ran
			m.requests.Wait()
			m.adapters.close()
		}()
	})
	var late error
	select {
	case <-m.drained:
	case <-ctx.Done():
		select {
		case <-m.drained: // both: it is not late
		default:
			late = ctx.Err()
		}
	}
	m.closeDB.Do(func() { m.closeErr = m.db.Close() })
	if late != nil {
		return late
	}
	return m.closeErr
}

// idle are the adapters that keep connections open for the next request.
type idle struct {
	mu  sync.Mutex
	all []interface{ CloseIdle() }
}

func (i *idle) add(a ...interface{ CloseIdle() }) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.all = append(i.all, a...)
}

func (i *idle) close() {
	i.mu.Lock()
	defer i.mu.Unlock()
	for _, a := range i.all {
		a.CloseIdle()
	}
}
