// SPDX-License-Identifier: Apache-2.0

// Package discovery finds one fort's services: through its Pylon and by probing
// configured addresses.
package discovery

import (
	"cmp"
	"context"
	"io"
	"log/slog"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/netx"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

const (
	// hostedTTL is how long a caller's hosted services are served without asking
	// Pylon again; hostedMaxAge how long while Pylon does not answer.
	hostedTTL    = 10 * time.Second
	hostedMaxAge = 60 * time.Second
	maxCatalog   = 16 << 20
)

type hosted struct {
	at       time.Time
	services []domain.TrackedService
}

// Discovery holds one fort's services. The fort-wide ones are the same for every
// caller; hosted ones are kept per token and never shared.
type Discovery struct {
	Log    *slog.Logger // nil: slog.Default()
	client *http.Client
	errors atomic.Uint64

	mu       sync.RWMutex
	services []domain.TrackedService
	previews string // see PreviewSource
	defaults domain.TokenDefaults
	hosted   map[string]hosted
}

func New() *Discovery {
	return &Discovery{client: netx.Client(5 * time.Second), hosted: map[string]hosted{}}
}

func (d *Discovery) log() *slog.Logger { return cmp.Or(d.Log, slog.Default()) }

// CloseIdle closes the connections that no request uses.
func (d *Discovery) CloseIdle() { d.client.CloseIdleConnections() }

// Errors counts failed catalog refreshes.
func (d *Discovery) Errors() uint64 { return d.errors.Load() }

// Services is a snapshot of the fort-wide services.
func (d *Discovery) Services() []domain.TrackedService {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return slices.Clone(d.services)
}

// PreviewSource is the CSP source of the fort's previews that its Pylon declared last, or "".
func (d *Discovery) PreviewSource() string {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.previews
}

// TokenDefaults are what the fort's Pylon said last that apps check its tokens with.
func (d *Discovery) TokenDefaults() domain.TokenDefaults {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.defaults
}

// Set replaces the services and reports whether that changed anything.
func (d *Discovery) Set(services []domain.TrackedService) bool {
	d.mu.Lock()
	defer d.mu.Unlock()
	changed := len(services) != len(d.services) || len(services) > 0 && !reflect.DeepEqual(services, d.services)
	d.services = services
	return changed
}

// Clear forgets everything, on sign-out.
func (d *Discovery) Clear() {
	d.Set(nil)
	d.mu.Lock()
	clear(d.hosted)
	d.previews = ""
	d.defaults = domain.TokenDefaults{}
	d.mu.Unlock()
}

// Refresh reads the fort's services: from Pylon when it has one, and for a local
// fort also by probing its configured addresses, which win over Pylon's entries.
// A failed Pylon request leaves a remote fort's known services alone.
func (d *Discovery) Refresh(ctx context.Context, f domain.Fort, token string) (changed bool, outcome domain.DiscoveryOutcome, signIn string) {
	var found []domain.TrackedService
	if f.Local {
		found = d.probeAll(ctx, f.Services)
		if f.PylonURL() == "" {
			return d.Set(found), domain.DiscoveryOK, ""
		}
	}
	services, outcome, signIn := d.catalog(ctx, f, token)
	if outcome != domain.DiscoveryOK && !f.Local {
		return false, outcome, signIn
	}
	for _, s := range services {
		// Hosted services are for this token's user alone (see Hosted).
		if !s.Hosted() && !slices.ContainsFunc(found, func(x domain.TrackedService) bool { return x.Name == s.Name }) {
			found = append(found, s)
		}
	}
	return d.Set(found), outcome, signIn
}

// Hosted lists the hosted services Pylon has for the caller token belongs to.
// Pylon decides which those are. None without a token.
func (d *Discovery) Hosted(ctx context.Context, f domain.Fort, token string) []domain.TrackedService {
	if token == "" || f.PylonURL() == "" {
		return nil
	}
	d.mu.RLock()
	known, ok := d.hosted[token]
	d.mu.RUnlock()
	if ok && time.Since(known.at) < hostedTTL {
		return known.services
	}
	services, outcome, _ := d.catalog(ctx, f, token)
	d.mu.Lock()
	defer d.mu.Unlock()
	switch outcome {
	case domain.DiscoveryOK:
		services = slices.DeleteFunc(services, func(s domain.TrackedService) bool { return !s.Hosted() })
		for k, h := range d.hosted {
			if time.Since(h.at) >= hostedMaxAge {
				delete(d.hosted, k)
			}
		}
		d.hosted[token] = hosted{time.Now(), services}
		return services
	case domain.DiscoveryFailed:
		if ok && time.Since(known.at) < hostedMaxAge {
			return known.services
		}
	default:
		delete(d.hosted, token)
	}
	return nil
}

func (d *Discovery) catalog(ctx context.Context, f domain.Fort, token string) ([]domain.TrackedService, domain.DiscoveryOutcome, string) {
	fail := func(why string, err error) ([]domain.TrackedService, domain.DiscoveryOutcome, string) {
		d.errors.Add(1)
		d.log().Warn("pylon services: "+why, "fort", f.Name, "error", err)
		return nil, domain.DiscoveryFailed, ""
	}
	base := f.PylonURL()
	if base == "" {
		return nil, domain.DiscoveryFailed, ""
	}
	status, body, err := d.get(ctx, base+"/api/services", token)
	if err != nil {
		return fail("request failed", err)
	}
	if status == http.StatusUnauthorized {
		d.log().Info("pylon refused the token", "fort", f.Name)
		return nil, domain.DiscoveryExpired, ""
	}
	o, err := wire.ParseObject(body)
	if err != nil {
		return fail("unreadable answer", err)
	}
	if u := o.String("passport_url"); u != "" {
		return nil, domain.DiscoveryAuthRequired, strings.TrimRight(u, "/")
	}
	if status/100 != 2 {
		return fail("refused", errStatus(status))
	}
	services, err := wire.Services(o)
	if err != nil {
		return fail("unreadable answer", err)
	}
	d.mu.Lock()
	d.previews = wire.PreviewSource(o)
	d.defaults = wire.TokenDefaults(o)
	d.mu.Unlock()
	return services, domain.DiscoveryOK, ""
}

type errStatus int

func (e errStatus) Error() string { return "status " + http.StatusText(int(e)) }

func (d *Discovery) get(ctx context.Context, url, token string) (int, []byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 0, nil, err
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := d.client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxCatalog))
	return resp.StatusCode, body, err
}

// probeAll asks every address for /ui/health, at once, and keeps their order.
func (d *Discovery) probeAll(ctx context.Context, services []domain.ServiceConfig) []domain.TrackedService {
	results := make([]*domain.TrackedService, len(services))
	var wg sync.WaitGroup
	for i, s := range services {
		wg.Go(func() {
			base := strings.TrimRight(s.URL, "/")
			status, body, err := d.get(ctx, base+"/ui/health", "")
			if err != nil {
				return
			}
			t, err := wire.ServiceFromManifest(body, base, status == http.StatusOK)
			if err != nil {
				d.log().Debug("unparseable /ui/health", "service", base, "error", err)
				return
			}
			results[i] = &t
		})
	}
	wg.Wait()
	found := []domain.TrackedService{}
	for _, r := range results {
		if r != nil {
			found = append(found, *r)
		}
	}
	return found
}
