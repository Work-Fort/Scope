// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/notify"
)

const (
	localPoll, remotePoll  = 10 * time.Second, 2 * time.Minute
	reconcileEvery         = 30 * time.Second
	minBackoff, maxBackoff = 2 * time.Second, time.Minute
	healthyAfter           = 30 * time.Second
)

// Run keeps the fort's services current and one notification stream open per
// service that has one, until ctx ends.
func (s *Server) Run(ctx context.Context) {
	var wg sync.WaitGroup
	defer wg.Wait()
	wg.Go(func() { s.streams(ctx) })
	for {
		every := localPoll
		if f, err := s.Lookup(ctx, s.Fort); err == nil {
			if !f.Local {
				every = remotePoll
			}
			s.refresh(ctx, s.Fort, s.Auth.Background(ctx, s.Fort))
		}
		select {
		case <-ctx.Done():
			return
		case <-s.wake:
		case <-time.After(every):
		}
	}
}

// subscribeURL joins a service's address and its notification_path; "" when the
// service has none.
func subscribeURL(svc domain.TrackedService) string {
	if svc.NotificationPath == nil || !svc.Connected || svc.Hosted() {
		return ""
	}
	path := strings.TrimSpace(*svc.NotificationPath)
	base := strings.TrimRight(strings.TrimSpace(svc.BaseURL), "/")
	switch {
	case path == "":
		return ""
	case strings.HasPrefix(base, "https://"), strings.HasPrefix(base, "http://"):
		base = "ws" + strings.TrimPrefix(base, "http")
	case !strings.HasPrefix(base, "wss://") && !strings.HasPrefix(base, "ws://"):
		return ""
	}
	return base + "/" + strings.TrimLeft(path, "/")
}

func (s *Server) wanted() map[string]string {
	out := map[string]string{}
	for _, svc := range s.state(s.Fort).Services() {
		if u := subscribeURL(svc); u != "" {
			out[svc.Name] = u
		}
	}
	return out
}

// streams starts and stops notification streams as services come and go.
func (s *Server) streams(ctx context.Context) {
	type stream struct {
		url  string
		stop context.CancelFunc
	}
	running := map[string]stream{}
	changes, stop := s.hub.subscribe()
	defer func() { stop() }()
	var wg sync.WaitGroup
	defer wg.Wait()
	for {
		wanted := s.wanted()
		for name, st := range running {
			if wanted[name] != st.url {
				st.stop()
				delete(running, name)
			}
		}
		for name := range s.hub.badgeCounts() {
			if wanted[name] == "" { // gone: it has no open actions to show
				s.hub.event(notify.Event{Badge: &notify.Badge{Service: name}})
			}
		}
		for name, url := range wanted {
			if _, ok := running[name]; !ok {
				slog.Info("subscribing to notifications", "service", name)
				sub, cancel := context.WithCancel(ctx)
				running[name] = stream{url, cancel}
				wg.Go(func() { s.follow(sub, name, url) })
			}
		}
		timer := time.NewTimer(reconcileEvery)
	wait:
		for {
			select {
			case <-ctx.Done():
				timer.Stop()
				for _, st := range running {
					st.stop()
				}
				return
			case <-timer.C:
				break wait
			case c, ok := <-changes:
				if !ok {
					changes, stop = s.hub.subscribe()
					break wait
				}
				if _, services := c.([]domain.TrackedService); services {
					timer.Stop()
					break wait
				}
			}
		}
	}
}

func (s *Server) follow(ctx context.Context, service, url string) {
	backoff := minBackoff
	for ctx.Err() == nil {
		started := time.Now()
		s.stream(ctx, service, url)
		if time.Since(started) >= healthyAfter {
			backoff = minBackoff
		}
		select {
		case <-ctx.Done():
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, maxBackoff)
	}
}

// stream runs one connection, from the service's own cursor on.
func (s *Server) stream(ctx context.Context, service, url string) {
	since, _ := s.store.NotificationCursor(ctx, s.Fort, service)
	s.mu.Lock()
	since = max(since, s.cursor[service])
	s.mu.Unlock()
	token := ""
	for _, svc := range s.state(s.Fort).Services() {
		// Not when the service has moved: the old address gets nothing.
		if svc.Name == service && subscribeURL(svc) == url {
			token = s.Auth.StreamToken(ctx, s.Fort, svc)
		}
	}
	sub := notify.Subscriber{Store: s.store}
	last, err := sub.Subscribe(ctx, service, url, notify.Options{Token: token, Since: since}, func(e notify.Event) {
		if ctx.Err() == nil {
			s.hub.event(e)
		}
	})
	if err != nil && ctx.Err() == nil {
		slog.Warn("notification stream failed", "service", service, "error", err)
	}
	if last > since {
		s.mu.Lock()
		s.cursor[service] = max(s.cursor[service], last)
		s.mu.Unlock()
		// Also when ctx has ended: this is how a restart avoids a replay.
		s.store.UpdateNotificationCursor(context.WithoutCancel(ctx), s.Fort, service, last)
	}
}
