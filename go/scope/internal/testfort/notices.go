// SPDX-License-Identifier: Apache-2.0

package testfort

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"
)

// Notice is an active maintenance notice, as Pylon shows it.
type Notice struct {
	ID       string    `json:"id"`
	Issuer   string    `json:"issuer"`
	Revision string    `json:"revision"`
	Kind     string    `json:"kind"`
	Severity string    `json:"severity"`
	Title    string    `json:"title"`
	Body     string    `json:"body"`
	Expires  time.Time `json:"expires_at"`
	// Extra is a field that no MaintenanceNotice has.
	Extra string `json:"details_url,omitempty"`
}

// Notices are Pylon's maintenance notices. Like Pylon, they keep for each caller what
// that one dismissed, and show nobody anything without a token.
type Notices struct {
	mu        sync.Mutex
	active    []any
	dismissed map[[3]string]string // caller, issuer and id -> revision
	asked     []string
}

// Publish replaces the active notices, each a Notice or something broken.
func (n *Notices) Publish(active ...any) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.active = active
}

// Dismissals are the requests to dismiss one so far, "bearer path body".
func (n *Notices) Dismissals() []string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return append([]string(nil), n.asked...)
}

func bearer(r *http.Request) string {
	return strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
}

func (n *Notices) of(r *http.Request) (out []any) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if bearer(r) == "" {
		return nil
	}
	for _, x := range n.active {
		if v, ok := x.(Notice); ok && n.dismissed[[3]string{bearer(r), v.Issuer, v.ID}] == v.Revision {
			continue
		}
		out = append(out, x)
	}
	return out
}

func (n *Notices) routes(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/maintenance-notices/{id}/dismiss", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		n.mu.Lock()
		defer n.mu.Unlock()
		n.asked = append(n.asked, bearer(r)+" "+r.URL.EscapedPath()+" "+string(body))
		var q struct{ Issuer, Revision string }
		if bearer(r) == "" || json.Unmarshal(body, &q) != nil {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		for _, x := range n.active {
			if v, ok := x.(Notice); ok && v.ID == r.PathValue("id") && v.Issuer == q.Issuer && v.Revision == q.Revision {
				if n.dismissed == nil {
					n.dismissed = map[[3]string]string{}
				}
				n.dismissed[[3]string{bearer(r), v.Issuer, v.ID}] = v.Revision
				w.WriteHeader(http.StatusNoContent)
				return
			}
		}
		w.WriteHeader(http.StatusConflict)
	})
}
