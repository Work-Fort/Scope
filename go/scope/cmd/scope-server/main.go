// SPDX-License-Identifier: Apache-2.0

// Command scope-server serves the WorkFort application's web shell and its
// backend. It takes the configuration of the Rust server of the same name:
// config.yaml, --metrics-listen-addr, SCOPE_METRICS_LISTEN_ADDR and RUST_LOG.
package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/config"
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

// webDir is where a program without the shell finds it: relative to the working
// directory, as the Rust server does.
const webDir = "web/shell/dist"

// version is set by the release build (-ldflags "-X main.version=…").
var version = "dev"

func shellFiles() fs.FS {
	if files := webdist.FS(); files != nil {
		return files
	}
	return os.DirFS(webDir)
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == "--version" {
		fmt.Println("workfort-server", version)
		return
	}
	slog.SetDefault(slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: logLevel(os.Getenv("RUST_LOG"))})))
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx); err != nil {
		slog.Error(err.Error())
		os.Exit(1)
	}
}

// logLevel reads RUST_LOG (info, scope_server=debug,warn): the most verbose
// level named, and only errors when it is unset.
func logLevel(v string) slog.Level {
	level := slog.LevelError
	names := map[string]slog.Level{"warn": slog.LevelWarn, "info": slog.LevelInfo, "debug": slog.LevelDebug, "trace": slog.LevelDebug}
	for _, d := range strings.Split(v, ",") {
		if l, ok := names[strings.ToLower(strings.TrimSpace(d[strings.LastIndex(d, "=")+1:]))]; ok {
			level = min(level, l)
		}
	}
	return level
}

func run(ctx context.Context) error {
	cfg, err := config.Load()
	if err != nil {
		return fmt.Errorf("failed to load config: %w", err)
	}
	db, err := store.Open(ctx, cfg.Database)
	if err != nil {
		return fmt.Errorf("failed to open database: %w", err)
	}
	defer db.Close()
	for _, f := range cfg.DomainForts() {
		if err := db.UpsertFort(ctx, f); err != nil {
			slog.Warn("failed to store fort", "fort", f.Name, "error", err)
		}
	}
	forts, err := db.ListForts(ctx)
	if err != nil {
		return err
	}
	if len(forts) == 0 {
		return errors.New("no forts configured")
	}
	fort := forts[0].Name
	if len(forts) > 1 {
		slog.Warn("scope-server supports one fort: using the first", "configured", len(forts), "fort", fort)
	}
	auth := server.NewBrowserAuth(server.NewCookieAuth(fort, cfg.PassportURLs()[fort], passport.New()), oidc.New())
	srv := server.New(server.Options{
		Ports: server.Ports{
			Proxy:           proxy.New(proxy.DefaultLimits),
			NewDiscovery:    func() server.Discovery { return discovery.New() },
			Notifications:   func(s domain.Store) server.Subscriber { return &notify.Subscriber{Store: s} },
			CeremonyOrigins: wire.CeremonyOrigins,
			TokenSettings:   oidc.New().TokenSettings,
			PreviewRequest:  wire.PreviewRequest, Preview: wire.Preview,
		},
		Store: db, Auth: auth, Browser: auth, Fort: fort, Web: shellFiles(),
		PublicOrigin: cfg.PublicOrigin,
	})

	failed := make(chan error, 2)
	listen := func(what, addr string, h http.Handler) (*http.Server, error) {
		ln, err := net.Listen("tcp", addr)
		if err != nil {
			return nil, fmt.Errorf("failed to bind %s: %w", what, err)
		}
		slog.Info("listening", "for", what, "address", addr)
		hs := &http.Server{Handler: h, ReadHeaderTimeout: 30 * time.Second, IdleTimeout: 3 * time.Minute}
		go func() { failed <- hs.Serve(ln) }()
		return hs, nil
	}
	if addr := server.MetricsAddr(os.Args[1:], os.Getenv("SCOPE_METRICS_LISTEN_ADDR")); addr != "" {
		hs, err := listen("metrics", addr, srv.MetricsHandler())
		if err != nil {
			return err
		}
		defer hs.Close()
	}
	hs, err := listen("scope-server", cfg.Listen, srv)
	if err != nil {
		return err
	}
	background, stop := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { srv.Run(background); close(done) }()
	defer func() { stop(); <-done }() // the streams' cursors are saved

	select {
	case err := <-failed:
		return err
	case <-ctx.Done():
	}
	// Open pages have streams that never end: give short requests a moment.
	grace, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	hs.Shutdown(grace)
	return hs.Close()
}
