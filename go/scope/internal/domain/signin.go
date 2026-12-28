// SPDX-License-Identifier: Apache-2.0

package domain

import "strings"

// Login is one sign-in attempt in the system's browser, from the page to open to
// the code that comes back. State and Verifier are its secrets.
type Login struct {
	ServerURL, IssuerURL, ClientID, RedirectURI string

	// AuthURL is the page to open.
	AuthURL                        string
	TokenEndpoint, State, Verifier string
}

// Tokens is a token endpoint's answer.
type Tokens struct{ AccessToken, IDToken, RefreshToken string }

// Preferred is the JWT for the fort's services: the ID token, else the access token.
func (t Tokens) Preferred() string {
	if id := strings.TrimSpace(t.IDToken); id != "" {
		return id
	}
	return strings.TrimSpace(t.AccessToken)
}

// SharkfinSession is a session of Sharkfin's own. Identity is its stored JSON form.
type SharkfinSession struct{ Token, ExpiresAt, Identity string }
