// SPDX-License-Identifier: Apache-2.0

// Package native is where the desktop and mobile apps come in. Like cmd/ for the
// web server, it chooses the providers behind the ports.
package native

import (
	"context"
	"encoding/json"
	"io/fs"

	"github.com/Work-Fort/Scope/go/scope/internal/discovery"
	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/host"
	"github.com/Work-Fort/Scope/go/scope/internal/notify"
	"github.com/Work-Fort/Scope/go/scope/internal/oidc"
	"github.com/Work-Fort/Scope/go/scope/internal/proxy"
	"github.com/Work-Fort/Scope/go/scope/internal/server"
	"github.com/Work-Fort/Scope/go/scope/internal/store"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// Options of an app. Web and Database are required; the rest is as in
// host.Options.
type Options struct {
	Web      fs.FS
	Database string // as in config.yaml; shared with the Rust apps
	Fort     string
	OpenURL  func(url string) error
	SignedIn func(fort string, err error)
	Secret   func(issuer string) string

	Commands    []string
	Native      func(ctx context.Context, command string, args json.RawMessage) (any, error)
	OwnStreams  bool
	AuthChanged func()
	// FortsChanged: see host.Options.
	FortsChanged func()
}

// Start opens the database and runs the app's private backend until its Close.
func Start(ctx context.Context, o Options) (*host.Host, error) {
	db, err := store.Open(ctx, o.Database)
	if err != nil {
		return nil, err
	}
	return host.Start(ctx, host.Options{
		Web: o.Web, Store: db, Identity: oidc.New(),
		Ports: server.Ports{
			Proxy:                    proxy.New(proxy.DefaultLimits),
			NewDiscovery:             func() server.Discovery { return discovery.New() },
			Notifications:            func(s domain.Store) server.Subscriber { return &notify.Subscriber{Store: s} },
			CeremonyOrigins:          wire.CeremonyOrigins,
			DismissMaintenanceNotice: wire.DismissMaintenanceNotice,
			TokenSettings:            oidc.New().TokenSettings,
			PreviewRequest:           wire.PreviewRequest, Preview: wire.Preview,
		},
		Fort: o.Fort, OpenURL: o.OpenURL, SignedIn: o.SignedIn, Secret: o.Secret,
		Commands: o.Commands, Native: o.Native, OwnStreams: o.OwnStreams, AuthChanged: o.AuthChanged, FortsChanged: o.FortsChanged,
	})
}
