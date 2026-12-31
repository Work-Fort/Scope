// SPDX-License-Identifier: Apache-2.0

package server

import (
	"slices"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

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
	return domain.SafeSegment(s) && !strings.Contains(s, ".")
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
