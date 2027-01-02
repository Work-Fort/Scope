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
	// callerTTL is how long a caller's own part of the catalog is served without asking
	// Pylon again; callerMaxAge how long while Pylon does not answer.
	callerTTL    = 10 * time.Second
	callerMaxAge = 60 * time.Second
	maxCatalog   = 16 << 20
)

type callerCatalog struct {
	at    time.Time
	stale bool // ask Pylon again, whatever at says
	domain.CallerCatalog
}

// Discovery holds one fort's services. The fort-wide ones are the same for every
// caller; hosted ones, maintenance notices, and whether the caller may change the fort's
// icon, are kept per token and never shared.
type Discovery struct {
	Log    *slog.Logger // nil: slog.Default()
	client *http.Client
	errors atomic.Uint64

	mu       sync.RWMutex
	services []domain.TrackedService
	previews string // see PreviewSource
	defaults domain.TokenDefaults
	icon     *domain.FortIconVersion // see Icon
	callers  map[string]callerCatalog
	// rechecks counts the calls of Recheck and the changes of icon: an answer that Pylon
	// gave before one isn't kept.
	rechecks uint64
}

func New() *Discovery {
	return &Discovery{client: netx.Client(5 * time.Second), callers: map[string]callerCatalog{}}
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

// Icon is the fort's icon as of the last Refresh, or nil when that isn't known.
func (d *Discovery) Icon() *domain.FortIconVersion {
	d.mu.RLock()
	defer d.mu.RUnlock()
	return d.icon
}

// setIcon reports whether the icon is another one than before. Then nothing that
// callers were told earlier counts any more.
func (d *Discovery) setIcon(icon *domain.FortIcon) bool {
	if icon == nil {
		return false
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.icon != nil && d.icon.SHA256 == icon.SHA256 {
		return false
	}
	d.icon = &icon.FortIconVersion
	d.rechecks++
	for token, c := range d.callers {
		c.stale = true
		d.callers[token] = c
	}
	return true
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
	clear(d.callers)
	d.icon = nil
	d.rechecks++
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
	services, own, outcome, signIn := d.catalog(ctx, f, token)
	if outcome != domain.DiscoveryOK && !f.Local {
		return false, outcome, signIn
	}
	for _, s := range services {
		// Hosted services are for this token's user alone (see ForCaller).
		if !s.Hosted() && !slices.ContainsFunc(found, func(x domain.TrackedService) bool { return x.Name == s.Name }) {
			found = append(found, s)
		}
	}
	newIcon := d.setIcon(own.Icon)
	return d.Set(found) || newIcon, outcome, signIn
}

// ForCaller is what Pylon lists for the caller token belongs to, and for nobody else.
// Pylon decides what that is. Nothing without a token.
func (d *Discovery) ForCaller(ctx context.Context, f domain.Fort, token string) domain.CallerCatalog {
	if token == "" || f.PylonURL() == "" {
		return domain.CallerCatalog{}
	}
	d.mu.RLock()
	known, ok := d.callers[token]
	rechecks := d.rechecks
	d.mu.RUnlock()
	if ok && !known.stale && time.Since(known.at) < callerTTL {
		return known.CallerCatalog
	}
	services, own, outcome, _ := d.catalog(ctx, f, token)
	d.mu.Lock()
	defer d.mu.Unlock()
	switch outcome {
	case domain.DiscoveryOK:
		own.Hosted = slices.DeleteFunc(services, func(s domain.TrackedService) bool { return !s.Hosted() })
		for k, c := range d.callers {
			if time.Since(c.at) >= callerMaxAge {
				delete(d.callers, k)
			}
		}
		if d.rechecks == rechecks {
			d.callers[token] = callerCatalog{at: time.Now(), CallerCatalog: own}
		}
		return own
	case domain.DiscoveryFailed:
		// As it is now: a notice may have been dismissed meanwhile.
		if known, ok = d.callers[token]; ok && time.Since(known.at) < callerMaxAge {
			return known.CallerCatalog
		}
	default:
		delete(d.callers, token)
	}
	return domain.CallerCatalog{}
}

// Recheck makes ForCaller ask Pylon again, after the caller dismissed a notice. Until
// Pylon answers there are no notices, so that one doesn't come back.
func (d *Discovery) Recheck(token string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.rechecks++
	if c, ok := d.callers[token]; ok {
		c.stale, c.Notices = true, nil
		d.callers[token] = c
	}
}

// catalog is one answer of Pylon's service list: all its services, and what else it says
// to the token's user alone (without Hosted).
func (d *Discovery) catalog(ctx context.Context, f domain.Fort, token string) ([]domain.TrackedService, domain.CallerCatalog, domain.DiscoveryOutcome, string) {
	fail := func(why string, err error) ([]domain.TrackedService, domain.CallerCatalog, domain.DiscoveryOutcome, string) {
		d.errors.Add(1)
		d.log().Warn("pylon services: "+why, "fort", f.Name, "error", err)
		return nil, domain.CallerCatalog{}, domain.DiscoveryFailed, ""
	}
	base := f.PylonURL()
	if base == "" {
		return nil, domain.CallerCatalog{}, domain.DiscoveryFailed, ""
	}
	status, body, err := d.get(ctx, base+"/api/services", token)
	if err != nil {
		return fail("request failed", err)
	}
	if status == http.StatusUnauthorized {
		d.log().Info("pylon refused the token", "fort", f.Name)
		return nil, domain.CallerCatalog{}, domain.DiscoveryExpired, ""
	}
	o, err := wire.ParseObject(body)
	if err != nil {
		return fail("unreadable answer", err)
	}
	if u := o.String("passport_url"); u != "" {
		return nil, domain.CallerCatalog{}, domain.DiscoveryAuthRequired, strings.TrimRight(u, "/")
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
	return services, domain.CallerCatalog{Notices: wire.MaintenanceNotices(o), Icon: wire.FortIcon(o)}, domain.DiscoveryOK, ""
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
