// SPDX-License-Identifier: Apache-2.0

package domain

import "strings"

// Login is one sign-in attempt in the system's browser, from the page to open to
// the code that comes back. State, Verifier and Nonce are its secrets.
type Login struct {
	ServerURL, IssuerURL, ClientID, RedirectURI string

	// AuthURL is the page to open.
	AuthURL                        string
	TokenEndpoint, State, Verifier string

	// Issuer is what the provider calls itself, which its ID tokens repeat; Nonce is
	// in the one of this attempt.
	Issuer, Nonce string
	// RevocationEndpoint is where a sign-out ends the refresh token, or "".
	RevocationEndpoint string
	// JWKSURI has the keys that the ID token must be signed with. "": it isn't checked.
	JWKSURI string
}

// HTTPConfirmation is the error of a sign-in that would go over plain http to another
// machine: the user has to agree first.
type HTTPConfirmation struct {
	// HTTPURL is the fort's address to sign in at once the user agreed. It is on https
	// when only the fort's provider is on plain http.
	HTTPURL string
	// HTTPSURL is the fort's address on https.
	HTTPSURL string
	Reason   string
}

func (e *HTTPConfirmation) Error() string { return "plain http needs the user's consent: " + e.Reason }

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
