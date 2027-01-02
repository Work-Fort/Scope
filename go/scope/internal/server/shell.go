// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"net/http"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/httpx"
)

type shellFrame struct {
	Type string `json:"type"`
	Data any    `json:"data"`
	// FortWide: the services hold no hosted ones, which are per caller, so the
	// shell keeps those it got from the services API.
	FortWide bool `json:"fort_wide,omitempty"`
	// FortIcon is the fort's icon, with its services. Whether the user may change it
	// isn't in it: only the services API says that.
	FortIcon *domain.FortIconVersion `json:"fort_icon,omitempty"`
}

// closeWait is how long a client that reads nothing may hold up the close.
const closeWait = time.Second

// shell serves /ws/shell: the current state first, then every change, until the
// client leaves or the session ends. 401 without a session and 403 from another
// origin come before the upgrade.
func (s *Server) shell(w http.ResponseWriter, r *http.Request) {
	who, ok := s.caller(w, r)
	if !ok {
		return
	}
	if !s.ownOrigin(r) {
		foreign(w)
		return
	}
	fort := who.Owner.Fort
	if s.App && fort != s.main() {
		http.Error(w, "the app shows another fort", http.StatusConflict)
		return
	}
	ws, err := httpx.Upgrade(w, r)
	if err != nil {
		return
	}
	defer ws.Close()
	s.metrics.shells.Add(1)
	defer s.metrics.shells.Add(-1)
	u, c := s.users.join(who.Owner, r.Header.Get("Cookie"))
	if u == nil {
		return
	}
	// Even if a write is stuck in a client that reads nothing.
	defer context.AfterFunc(u.ctx, func() { time.AfterFunc(closeWait, func() { ws.Close() }) })()
	defer func() {
		ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNoStatusReceived, ""), time.Now().Add(closeWait))
	}()
	defer s.users.leave(u, c) // before the close: it needs no answer
	// Both before the first state, so nothing is missed.
	changes, stop := s.hub.subscribe()
	defer stop()
	events, stopEvents := u.hub.subscribe()
	defer stopEvents()

	// The session may have ended after the request was checked and before join,
	// when a sign-out couldn't find the connection yet.
	role, ok := s.recheck(u, c)
	if !ok {
		return
	}
	send := func(f shellFrame) bool {
		if u.ctx.Err() != nil {
			return false // nothing goes out once the session is known to have ended
		}
		ws.SetWriteDeadline(time.Now().Add(30 * time.Second))
		return ws.WriteMessage(websocket.TextMessage, encode(f)) == nil
	}
	visible := map[string]bool{}
	services := func(all []domain.TrackedService, icon *domain.FortIconVersion) bool {
		all = domain.FilterForRole(all, role)
		clear(visible)
		for _, svc := range all {
			visible[svc.Name] = true
		}
		return send(shellFrame{Type: "services_changed", Data: all, FortWide: true, FortIcon: icon})
	}
	all := s.services(u.ctx, fort)
	if !services(all, s.state(fort).Icon()) {
		return
	}
	// held: a count wasn't sent, as its service isn't visible. The badge can overtake
	// the news of its service, and the hub doesn't repeat it.
	held := false
	badges := func() bool {
		all := u.hub.badgeCounts()
		held = false
		for name := range all {
			if !visible[name] {
				delete(all, name)
				held = true
			}
		}
		return send(shellFrame{Type: "service_badges", Data: all})
	}
	if !badges() {
		return
	}

	gone := make(chan struct{})
	go func() { // reads answer pings and notice the close
		defer close(gone)
		ws.SetReadLimit(64 << 10)
		for {
			if _, _, err := ws.NextReader(); err != nil {
				return
			}
		}
	}()
	var due <-chan time.Time
	if !s.App { // which the account tells of a sign-out
		t := time.NewTicker(s.SessionCheck)
		defer t.Stop()
		due = t.C
	}
	for {
		sent := true
		select {
		case <-gone:
			return
		case <-u.ctx.Done():
			return
		case <-due:
			role, sent = s.recheck(u, c)
		case <-c.check:
			role, sent = s.recheck(u, c)
		case v, ok := <-changes:
			all, _ := v.(fortServices)
			sent = ok && (all.fort != fort || services(all.services, all.icon) && (!held || badges()))
		case v, ok := <-events:
			e, _ := v.(domain.NotificationEvent)
			switch {
			case !ok:
				return
			case e.Notification != nil:
				sent = send(shellFrame{Type: "notification", Data: e.Notification})
			case e.Read != nil:
				sent = send(shellFrame{Type: "notifications_read", Data: e.Read})
			case e.Badge != nil && e.Badge.Count != 0 && !visible[e.Badge.Service]:
				held = true
			case e.Badge != nil:
				sent = send(shellFrame{Type: "service_badge", Data: e.Badge})
			}
		}
		if !sent {
			return
		}
	}
}
