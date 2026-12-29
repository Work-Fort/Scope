// SPDX-License-Identifier: Apache-2.0

package domain

import (
	"slices"
	"strings"
)

// The cookies that Scope's web server gives browsers. No backend may set or see them.
const (
	SessionCookie = "workfort_session"
	SignInCookie  = "workfort_signin"
	// HostPrefix: browsers take such a cookie from this very host only, over HTTPS.
	// Another fort on a sibling subdomain can't plant one here.
	HostPrefix = "__Host-"
)

// PasswordCookie is the session cookie of the fort's own sign-in service.
const PasswordCookie = "better-auth.session_token"

// ReservedCookie is true for the names of Scope's own cookies.
func ReservedCookie(name string) bool {
	if len(name) >= len(HostPrefix) && strings.EqualFold(name[:len(HostPrefix)], HostPrefix) {
		name = name[len(HostPrefix):]
	}
	return slices.ContainsFunc([]string{SessionCookie, SignInCookie}, func(own string) bool { return strings.EqualFold(name, own) })
}
