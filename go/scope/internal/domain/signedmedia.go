// SPDX-License-Identifier: Apache-2.0

package domain

import (
	"slices"
	"strings"
)

// sharedUIRoute is Scope's own route among the services' names, below
// /forts/{fort}/api/: no service answers there.
const sharedUIRoute = "shared-ui"

// SafeSegment: one segment of a path, of plain characters only.
func SafeSegment(s string) bool {
	return s != "" && s != "." && s != ".." && !strings.ContainsFunc(s, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("._-", r))
	})
}

// IsSignedMedia: a service's /media/{seg}[/{seg}...] with exp and sig. The signature
// is the authorization, so the request goes on without a token or cookie.
func IsSignedMedia(path, query string) bool {
	rest, ok := strings.CutPrefix(path, "/media/")
	if !ok || slices.ContainsFunc(strings.Split(rest, "/"), func(s string) bool { return !SafeSegment(s) }) {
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

// IsSignedMediaRoute: the same by its address here, /forts/{fort}/api/{service}/media/...
// path is escaped, as it came.
func IsSignedMediaRoute(path, query string) bool {
	rest, ok := strings.CutPrefix(path, "/forts/")
	fort, rest, _ := strings.Cut(rest, "/")
	rest, api := strings.CutPrefix(rest, "api/")
	service, rest, _ := strings.Cut(rest, "/")
	return ok && api && fort != "" && service != "" && service != sharedUIRoute && IsSignedMedia("/"+rest, query)
}
