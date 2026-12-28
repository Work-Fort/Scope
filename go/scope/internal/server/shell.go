// SPDX-License-Identifier: Apache-2.0

package server

import (
	"bytes"
	"encoding/json"
	"net/http"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/notify"
	"github.com/Work-Fort/Scope/go/scope/internal/proxy"
)

type shellFrame struct {
	Type string `json:"type"`
	Data any    `json:"data"`
	// FortWide: the services hold no hosted ones, which are per caller, so the
	// shell keeps those it got from the services API.
	FortWide bool `json:"fort_wide,omitempty"`
}

// shell serves /ws/shell: the current state first, then every change.
func (s *Server) shell(w http.ResponseWriter, r *http.Request) {
	ws, err := proxy.Upgrade(w, r)
	if err != nil {
		return
	}
	defer ws.Close()
	s.metrics.shells.Add(1)
	defer s.metrics.shells.Add(-1)
	changes, stop := s.hub.subscribe() // before the first state, so nothing is missed
	defer stop()

	_, role := s.Auth.Session(r.Context(), s.Fort, r.Header)
	send := func(f shellFrame) bool {
		var b bytes.Buffer
		e := json.NewEncoder(&b)
		e.SetEscapeHTML(false)
		if e.Encode(f) != nil {
			return false
		}
		ws.SetWriteDeadline(time.Now().Add(30 * time.Second))
		return ws.WriteMessage(websocket.TextMessage, bytes.TrimSpace(b.Bytes())) == nil
	}
	visible := map[string]bool{}
	services := func(all []domain.TrackedService) bool {
		all = domain.FilterForRole(all, role)
		clear(visible)
		for _, svc := range all {
			visible[svc.Name] = true
		}
		return send(shellFrame{Type: "services_changed", Data: all, FortWide: true})
	}
	if !services(s.services(r.Context(), s.Fort)) {
		return
	}
	badges := s.hub.badgeCounts()
	for name := range badges {
		if !visible[name] {
			delete(badges, name)
		}
	}
	if !send(shellFrame{Type: "service_badges", Data: badges}) {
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
	for {
		select {
		case <-gone:
			return
		case c, ok := <-changes:
			if !ok {
				return
			}
			sent := true
			switch c := c.(type) {
			case []domain.TrackedService:
				sent = services(c)
			case notify.Event:
				switch {
				case c.Notification != nil:
					sent = send(shellFrame{Type: "notification", Data: c.Notification})
				case c.Read != nil:
					sent = send(shellFrame{Type: "notifications_read", Data: c.Read})
				case c.Badge != nil && (c.Badge.Count == 0 || visible[c.Badge.Service]):
					sent = send(shellFrame{Type: "service_badge", Data: c.Badge})
				}
			}
			if !sent {
				return
			}
		}
	}
}
