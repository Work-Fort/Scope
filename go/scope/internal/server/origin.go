// SPDX-License-Identifier: Apache-2.0

package server

import (
	"net/http"
	"net/url"
	"strings"
)

func foreign(w http.ResponseWriter) {
	http.Error(w, "not a request of the app's own page", http.StatusForbidden)
}

// sameSite reports whether every Sec-Fetch-Site says same-origin. Browsers name
// the caller there; a page can't change it.
func sameSite(h http.Header) bool {
	for _, v := range h.Values("Sec-Fetch-Site") {
		if v != "same-origin" {
			return false
		}
	}
	return true
}

// ownPage: a session cookie doesn't say that a request comes from Scope's own
// page. Some browsers leave Origin out of same-origin requests, so then
// Sec-Fetch-Site must say it.
func (s *Server) ownPage(r *http.Request) bool {
	if len(r.Header.Values("Origin")) > 0 {
		return s.ownOrigin(r)
	}
	return len(r.Header.Values("Sec-Fetch-Site")) > 0 && sameSite(r.Header)
}

// ownOrigin reports whether Origin names Scope: PublicOrigin when one is
// configured, else the host the request was sent to. TLS usually ends before
// Scope, so only a configured origin also pins the scheme.
func (s *Server) ownOrigin(r *http.Request) bool {
	values := r.Header.Values("Origin")
	if len(values) != 1 || !sameSite(r.Header) {
		return false
	}
	scheme, host, ok := splitOrigin(values[0])
	if !ok {
		return false
	}
	own := s.PublicOrigin
	if own == "" {
		own = scheme + "://" + r.Host
	}
	ownScheme, ownHost, ok := splitOrigin(own)
	return ok && scheme == ownScheme && host == ownHost
}

// splitOrigin returns an http(s) origin's scheme, and its host with the port.
func splitOrigin(origin string) (scheme, host string, ok bool) {
	u, err := url.Parse(strings.TrimSuffix(strings.TrimSpace(origin), "/"))
	if err != nil || u.Hostname() == "" || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return "", "", false
	}
	port := u.Port()
	switch {
	case u.Scheme != "http" && u.Scheme != "https":
		return "", "", false
	case port == "" && u.Scheme == "http":
		port = "80"
	case port == "":
		port = "443"
	}
	return u.Scheme, strings.ToLower(u.Hostname()) + ":" + port, true
}

func isSignOut(path string) bool {
	p, err := url.PathUnescape(path)
	return err == nil && strings.TrimRight(p, "/") == "/v1/sign-out"
}
