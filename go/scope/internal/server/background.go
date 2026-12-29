// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

const (
	localPoll, remotePoll  = 10 * time.Second, 2 * time.Minute
	reconcileEvery         = 30 * time.Second
	minBackoff, maxBackoff = 2 * time.Second, time.Minute
	healthyAfter           = 30 * time.Second
)

// Run keeps the fort's services current until ctx ends. Then it ends the users'
// shells and notification streams.
func (s *Server) Run(ctx context.Context) {
	defer s.users.close()
	if !s.OwnStreams {
		s.users.startLocal()
	}
	var looks sync.WaitGroup
	defer looks.Wait()
	for {
		every := localPoll
		fort := s.main()
		if f, err := s.Lookup(ctx, fort); err == nil {
			if !f.Local {
				every = remotePoll
			}
			done := make(chan struct{})
			looks.Go(func() {
				defer close(done)
				s.refresh(ctx, fort, s.Auth.Background(ctx, fort))
			})
			select {
			case <-done:
			case <-s.switched: // the next one doesn't wait for a fort that is slow
			}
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

// wanted are the streams to keep open: service -> address. On the web server
// those are of services that may get the user's token: what another one sends
// isn't meant for this user.
func (s *Server) wanted(fort string) map[string]string {
	out := map[string]string{}
	for _, svc := range s.state(fort).Services() {
		if u := subscribeURL(svc); u != "" && (s.App || svc.MayGetUserToken()) {
			out[svc.Name] = u
		}
	}
	return out
}

// streams starts and stops a user's notification streams as services come and go.
func (s *Server) streams(ctx context.Context, u *user) {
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
		wanted := s.wanted(u.owner.Fort)
		for name, st := range running {
			if wanted[name] != st.url {
				st.stop()
				delete(running, name)
			}
		}
		for name := range u.hub.badgeCounts() {
			if wanted[name] == "" { // gone: it has no open actions to show
				u.hub.event(domain.NotificationEvent{Badge: &domain.Badge{Service: name}})
			}
		}
		for name, url := range wanted {
			if _, ok := running[name]; !ok {
				slog.Info("subscribing to notifications", "service", name)
				sub, cancel := context.WithCancel(ctx)
				running[name] = stream{url, cancel}
				wg.Go(func() { s.follow(sub, u, name, url) })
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
			case _, ok := <-changes: // the services
				if !ok {
					changes, stop = s.hub.subscribe()
				}
				timer.Stop()
				break wait
			}
		}
	}
}

func (s *Server) follow(ctx context.Context, u *user, service, url string) {
	backoff := minBackoff
	for ctx.Err() == nil {
		started := time.Now()
		s.stream(ctx, u, service, url)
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

// streamToken is a token of the user's own sessions for a service's stream, with
// the session it is of. Without one there is no stream: nobody else's will do.
func (s *Server) streamToken(ctx context.Context, u *user, service, url string) (token string, session http.Header, ok bool) {
	fort := u.owner.Fort
	services := s.state(fort).Services()
	i := slices.IndexFunc(services, func(svc domain.TrackedService) bool {
		return svc.Name == service && subscribeURL(svc) == url // else it moved: the old address gets nothing
	})
	if i < 0 {
		return "", nil, false
	}
	if s.App {
		return s.Auth.ServiceToken(ctx, fort, services[i], nil), nil, true
	}
	for _, cookie := range s.users.cookies(u) {
		session = http.Header{"Cookie": {cookie}}
		if token = s.Auth.ServiceToken(ctx, fort, services[i], session); token != "" {
			return token, session, true
		}
	}
	s.users.check(u) // they may have ended
	return "", nil, false
}

// stream runs one connection, from the user's own cursor for the service on.
func (s *Server) stream(ctx context.Context, u *user, service, url string) {
	token, session, ok := s.streamToken(ctx, u, service, url)
	if !ok || ctx.Err() != nil {
		return
	}
	store, fort := s.store.ForOwner(u.owner), u.owner.Fort
	since, _ := store.NotificationCursor(ctx, fort, service)
	_, err := s.Notifications(store).Subscribe(ctx, service, url, domain.Subscription{Token: token, Since: since, Moved: func(cursor int64) {
		// Also when ctx has ended: this is how coming back avoids a replay.
		if err := store.UpdateNotificationCursor(context.WithoutCancel(ctx), fort, service, cursor); err != nil {
			slog.Warn("notification cursor not saved", "service", service, "error", err)
		}
	}}, func(e domain.NotificationEvent) {
		if ctx.Err() == nil {
			u.hub.event(e)
		}
	})
	if err == nil || ctx.Err() != nil {
		return
	}
	slog.Warn("notification stream failed", "service", service, "error", err)
	if errors.Is(err, domain.ErrTokenRefused) && !s.App {
		s.Auth.Refused(fort, token, session)
		s.users.check(u)
	}
}
