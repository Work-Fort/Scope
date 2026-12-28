// SPDX-License-Identifier: Apache-2.0

package server

import (
	"slices"
	"strings"
)

func safeSegment(s string) bool {
	return s != "" && s != "." && s != ".." && !strings.ContainsFunc(s, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("._-", r))
	})
}

// isSignedMedia: /media/{seg}[/{seg}...] with exp and sig. The signature is the
// authorization, so the request goes on without a token or cookie.
func isSignedMedia(path, query string) bool {
	rest, ok := strings.CutPrefix(path, "/media/")
	if !ok || slices.ContainsFunc(strings.Split(rest, "/"), func(s string) bool { return !safeSegment(s) }) {
		return false
	}
	has := func(key string) bool {
		return slices.ContainsFunc(strings.Split(query, "&"), func(p string) bool {
			v, ok := strings.CutPrefix(p, key+"=")
			return ok && v != ""
		})
	}
	return has("exp") && has("sig")
}

// hasDotSegment finds "." and ".." segments, also percent-encoded: they could
// leave the service's base path with the user's token. Browsers resolve them.
func hasDotSegment(path string) bool {
	return slices.ContainsFunc(strings.Split(path, "/"), func(s string) bool {
		s = strings.ReplaceAll(strings.ToLower(s), "%2e", ".")
		return s == "." || s == ".."
	})
}

// isServiceRef: a Pylon record ID or slug, checked on the raw segment, so
// encoded dots and separators fail.
func isServiceRef(s string) bool {
	if s == "" || len(s) > 128 || s[0] == '-' || s[0] == '_' {
		return false
	}
	return safeSegment(s) && !strings.Contains(s, ".")
}

// adminServicesPath maps a request below /forts/{fort}/api/admin to Pylon's
// service-admin API; "" when it isn't part of it.
func adminServicesPath(method, rest string) string {
	rest = strings.TrimSuffix(rest, "/")
	allowed := func(path string, methods ...string) string {
		if slices.Contains(methods, method) {
			return "/api/admin" + path
		}
		return ""
	}
	if rest == "/services" {
		return allowed(rest, "GET", "POST")
	}
	name, ok := strings.CutPrefix(rest, "/services/")
	switch {
	case !ok:
		return ""
	case name == "probe":
		return allowed(rest, "POST")
	case isServiceRef(name):
		return allowed(rest, "GET", "PUT", "DELETE")
	}
	return ""
}
