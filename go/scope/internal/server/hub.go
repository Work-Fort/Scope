// SPDX-License-Identifier: Apache-2.0

package server

import (
	"maps"
	"sync"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// hub passes live changes on: the server's has the fort's services
// (fortServices), each user's has their domain.NotificationEvents and
// keeps their badge counts.
type hub struct {
	mu     sync.Mutex
	subs   map[chan any]bool
	badges map[string]uint64
}

func newHub() *hub { return &hub{subs: map[chan any]bool{}, badges: map[string]uint64{}} }

// subscribe returns a channel that is closed when its reader falls too far
// behind: the shell then reconnects and starts from a full state.
func (h *hub) subscribe() (<-chan any, func()) {
	c := make(chan any, 256)
	h.mu.Lock()
	h.subs[c] = true
	h.mu.Unlock()
	return c, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if h.subs[c] {
			delete(h.subs, c)
			close(c)
		}
	}
}

func (h *hub) send(v any) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.sendLocked(v)
}

func (h *hub) sendLocked(v any) {
	for c := range h.subs {
		select {
		case c <- v:
		default:
			delete(h.subs, c)
			close(c)
		}
	}
}

// fortServices says whose services they are: the main fort of an app can change.
type fortServices struct {
	fort     string
	services []domain.TrackedService
	icon     *domain.FortIconVersion
}

func (h *hub) services(fort string, s []domain.TrackedService, icon *domain.FortIconVersion) {
	h.send(fortServices{fort, s, icon})
}

// event passes a notification event on; a badge only when it changed.
func (h *hub) event(e domain.NotificationEvent) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if b := e.Badge; b != nil {
		if h.badges[b.Service] == b.Count {
			return
		}
		if h.badges[b.Service] = b.Count; b.Count == 0 {
			delete(h.badges, b.Service)
		}
	}
	h.sendLocked(e)
}

// badgeCounts are the services' counts, none of them 0.
func (h *hub) badgeCounts() map[string]uint64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	return maps.Clone(h.badges)
}
