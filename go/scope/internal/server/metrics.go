// SPDX-License-Identifier: Apache-2.0

package server

import (
	"bufio"
	"context"
	"fmt"
	"net"
	"net/http"
	"strings"
	"sync/atomic"
)

// Version is reported by /v1/health and /metrics; release builds set it.
var Version = "0.1.0"

// MetricsAddr is the /metrics listen address: --metrics-listen-addr, else
// SCOPE_METRICS_LISTEN_ADDR. "" (no listener) when neither is set.
func MetricsAddr(args []string, env string) string {
	const flag = "--metrics-listen-addr"
	addr := env
	for i, a := range args {
		if a == flag && i+1 < len(args) {
			addr = args[i+1]
		} else if v, ok := strings.CutPrefix(a, flag+"="); ok {
			addr = v
		}
	}
	return strings.TrimSpace(addr)
}

var statusClasses = [5]string{"2xx", "3xx", "4xx", "5xx", "error"}

type metrics struct {
	storeUp, shells atomic.Int64
	proxied         [5]atomic.Uint64
}

func (m *metrics) record(status int, failed bool) {
	i := 3
	switch {
	case failed:
		i = 4
	case status < 300: // 101 too: a WebSocket that opened
		i = 0
	case status < 400:
		i = 1
	case status < 500:
		i = 2
	}
	m.proxied[i].Add(1)
}

func (s *Server) checkStore(ctx context.Context) error {
	err := s.store.Ping(ctx)
	up := int64(1)
	if err != nil {
		up = 0
	}
	s.metrics.storeUp.Store(up)
	return err
}

// health reports this server's own state only: a fort's outage doesn't make it
// unhealthy.
func (s *Server) health(w http.ResponseWriter, r *http.Request) {
	status, code, store := "ok", http.StatusOK, map[string]string{"status": "ok"}
	if err := s.checkStore(r.Context()); err != nil {
		status, code, store = "unhealthy", http.StatusServiceUnavailable, map[string]string{"status": "unhealthy", "error": err.Error()}
	}
	writeJSON(w, code, map[string]any{"status": status, "version": Version, "checks": map[string]any{"store": store}})
}

// MetricsHandler serves GET /metrics and nothing else, for a listener of its own.
func (s *Server) MetricsHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /metrics", func(w http.ResponseWriter, r *http.Request) {
		s.checkStore(r.Context())
		var b strings.Builder
		family := func(name, kind, help string) { fmt.Fprintf(&b, "# HELP %s %s\n# TYPE %s %s\n", name, help, name, kind) }
		family("scope_server_build_info", "gauge", "scope-server build information.")
		fmt.Fprintf(&b, "scope_server_build_info{version=%q} 1\n", Version)
		family("scope_server_store_up", "gauge", "Whether the local store answered its last liveness check (1) or not (0).")
		fmt.Fprintf(&b, "scope_server_store_up %d\n", s.metrics.storeUp.Load())
		family("scope_server_shell_ws_connections", "gauge", "Open /ws/shell connections.")
		fmt.Fprintf(&b, "scope_server_shell_ws_connections %d\n", s.metrics.shells.Load())
		family("scope_server_proxy_requests_total", "counter", "Requests proxied under /forts/{fort}/api/, by response status class.")
		for i, class := range statusClasses {
			fmt.Fprintf(&b, "scope_server_proxy_requests_total{status_class=%q} %d\n", class, s.metrics.proxied[i].Load())
		}
		family("scope_server_discovery_errors_total", "counter", "Failed Pylon service discovery refreshes.")
		fmt.Fprintf(&b, "scope_server_discovery_errors_total %d\n", s.discoveryErrors())
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.Write([]byte(b.String()))
	})
	return mux
}

// recorder counts a proxied request once its status is known.
type recorder struct {
	http.ResponseWriter
	m      *metrics
	failed bool // set before the answer is written
	done   bool
	status int
}

func (r *recorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

func (r *recorder) WriteHeader(status int) {
	if !r.done && status >= 200 {
		r.done, r.status = true, status
	}
	r.ResponseWriter.WriteHeader(status)
}

func (r *recorder) Write(p []byte) (int, error) {
	if !r.done {
		r.WriteHeader(http.StatusOK)
	}
	return r.ResponseWriter.Write(p)
}

func (r *recorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	r.done, r.status = true, http.StatusSwitchingProtocols
	return http.NewResponseController(r.ResponseWriter).Hijack()
}
