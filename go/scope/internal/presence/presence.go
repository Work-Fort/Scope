// SPDX-License-Identifier: Apache-2.0

// Package presence tells the user's forts which version of the app runs here, so that
// they and who helps them can see it (#workfort-product#872).
//
// It only ever sends. The app is not enrolled by it: no answer is read, so a fort can't ask
// for anything this way, and nothing goes to anyone but the forts that the user is signed in
// to. One without Sentinel gets nothing.
package presence

import (
	"bytes"
	"context"
	"log/slog"
	"net/http"
	"slices"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

const (
	service = "sentinel"
	path    = "/v1/connected-clients"

	// every is how often a fort hears from an app that goes on running.
	every = 30 * time.Minute
	// retry is for a fort that didn't answer.
	retry = 5 * time.Minute
	// limit is for one fort, with finding its services and a new token.
	limit = 45 * time.Second
)

// Host is what this needs of host.Host.
type Host interface {
	// ClientID is this installation's.
	ClientID(ctx context.Context) (string, error)
	// SignIns are the forts that the user is signed in to. The value is another one after
	// somebody else signed in, or at another address.
	SignIns(ctx context.Context) (map[string]string, error)
	// ServiceNames are a fort's services that take the user's token; nil: not known.
	ServiceNames(ctx context.Context, fort string) []string
	CallFort(ctx context.Context, fort, service, method, path string, body []byte) (status int, answer []byte, err error)
}

// Reporter reports until the context of its Run ends.
type Reporter struct {
	host   func() Host
	client func(ctx context.Context) (domain.Client, error)
	wake   chan struct{}
	told   map[string]told // Run's own
}

// told is what a fort knows.
type told struct {
	signIn string
	body   []byte // nil: it has no Sentinel, or didn't take the report
	next   time.Time
}

// New makes a Reporter. host is asked from Run on. client is asked only when a fort has
// Sentinel; it may take a moment.
func New(host func() Host, client func(ctx context.Context) (domain.Client, error)) *Reporter {
	return &Reporter{host: host, client: client, wake: make(chan struct{}, 1), told: map[string]told{}}
}

// Wake says that something may have changed: the forts, their sign-ins, or what is known of
// newer versions. It never waits.
func (r *Reporter) Wake() {
	select {
	case r.wake <- struct{}{}:
	default:
	}
}

// Run reports to every fort at its start, after changes, and now and then.
func (r *Reporter) Run(ctx context.Context) {
	for {
		t := time.NewTimer(r.round(ctx))
		select {
		case <-ctx.Done():
			t.Stop()
			return
		case <-r.wake:
			t.Stop()
		case <-t.C:
		}
	}
}

// round tells each fort what it doesn't know yet, and says how long that is good for. The
// forts are asked at once: one that is down must not hold up the others.
func (r *Reporter) round(ctx context.Context) time.Duration {
	h := r.host()
	signIns, err := h.SignIns(ctx)
	if err != nil {
		slog.Debug("client version: no list of forts", "error", err)
		return retry
	}
	client := sync.OnceValues(func() ([]byte, error) { return r.report(ctx, h) })
	var wg sync.WaitGroup
	var mu sync.Mutex
	now := map[string]told{} // without the forts that are gone
	for fort, signIn := range signIns {
		before := r.told[fort]
		if before.signIn != signIn {
			before = told{signIn: signIn}
		}
		wg.Go(func() {
			after := tell(ctx, h, fort, before, client)
			mu.Lock()
			defer mu.Unlock()
			now[fort] = after
		})
	}
	wg.Wait()
	r.told = now
	wait := every
	for _, f := range now {
		wait = min(wait, time.Until(f.next))
	}
	return max(wait, time.Second)
}

func (r *Reporter) report(ctx context.Context, h Host) ([]byte, error) {
	id, err := h.ClientID(ctx)
	if err != nil {
		return nil, err
	}
	c, err := r.client(ctx)
	if err != nil {
		return nil, err
	}
	return wire.ClientReport(id, c)
}

func tell(ctx context.Context, h Host, fort string, before told, client func() ([]byte, error)) told {
	ctx, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	after := func(body []byte, d time.Duration) told { return told{before.signIn, body, time.Now().Add(d)} }
	services := h.ServiceNames(ctx, fort)
	if services == nil {
		return after(nil, retry)
	}
	if !slices.Contains(services, service) {
		return after(nil, every)
	}
	body, err := client()
	if err != nil {
		slog.Warn("client version: not known", "error", err)
		return after(nil, retry)
	}
	if bytes.Equal(body, before.body) && time.Until(before.next) > 0 {
		return before
	}
	status, _, err := h.CallFort(ctx, fort, service, http.MethodPost, path, body)
	switch {
	case err != nil || status >= http.StatusInternalServerError || status == http.StatusTooManyRequests:
		slog.Debug("client version: not reported", "fort", fort, "status", status, "error", err)
		return after(nil, retry)
	case status/100 != 2: // such as an older Sentinel without this route
		slog.Debug("client version: refused", "fort", fort, "status", status)
		return after(nil, every)
	}
	return after(body, every)
}
