// SPDX-License-Identifier: Apache-2.0

package domain

import (
	"errors"
	"strings"
)

// Owner is whose notifications, preferences and replay cursors a Store works on.
//
// Without a UserID it is the machine's own single user (the desktop and mobile apps),
// whose rows are kept per fort as well.
// Rows from before owners existed are its, so the web server, which serves many
// users, never shows them to anyone.
type Owner struct{ UserID, Fort string }

// oidcUser begins the user ID of everyone who signed in with OpenID Connect.
const oidcUser = "oidc:"

// UserOwner is the signed-in user of a fort, as its own sign-in service names them. It
// is false without a user ID or a fort: that would name the zero Owner, or nobody. It is
// also false for an ID that only OIDCOwner may make.
func UserOwner(userID, fort string) (Owner, bool) {
	if strings.TrimSpace(userID) == "" || fort == "" || strings.HasPrefix(userID, oidcUser) {
		return Owner{}, false
	}
	return Owner{userID, fort}, true
}

// OIDCOwner is the user that issuer calls subject, which is unique there only. An issuer
// has no fragment, so the first # ends it.
func OIDCOwner(issuer, subject, fort string) (Owner, bool) {
	if issuer == "" || strings.Contains(issuer, "#") || strings.TrimSpace(subject) == "" || fort == "" {
		return Owner{}, false
	}
	return Owner{oidcUser + issuer + "#" + subject, fort}, true
}

// Local is true for the zero Owner.
func (o Owner) Local() bool { return o.UserID == "" }

// Caller is who a request is from, as the fort's sign-in names them. It is never
// built from anything else the client sent.
type Caller struct {
	Owner Owner
	Role  string
}

// Why nobody is signed in. Neither may be answered with a user's data.
var (
	// ErrSignedOut: no session, or one that ended.
	ErrSignedOut = errors.New("not signed in")
	// ErrUnavailable: the sign-in service can't tell.
	ErrUnavailable = errors.New("can't check the session")
)
