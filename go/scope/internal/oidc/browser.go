// SPDX-License-Identifier: Apache-2.0

package oidc

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// What only the web server's sign-in needs: it keeps many users apart, so unlike
// an app it has to know for itself whose tokens it got.

// clockSkew is how far the provider's clock may be off.
const clockSkew = time.Minute

// Offered tells whether the fort's Pylon names an OIDC provider that browsers can sign
// in with. A Pylon without GET /api/discovery has none.
func (c *Client) Offered(ctx context.Context, fortURL string) (bool, error) {
	status, body, err := c.call(ctx, http.MethodGet, fortURL+"/api/discovery", "", nil)
	if status == http.StatusNotFound {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("fort discovery failed: %w", err)
	}
	d, err := wire.Discovery(body)
	return err == nil && strings.TrimSpace(d.Oidc.ClientId) != "" && checkAddress(d.Oidc.IssuerUrl, true) == nil, nil
}

// TokenSettings are the issuer that the fort's Pylon names, and where that one has its
// keys: "" when it doesn't tell. A Pylon without GET /api/discovery has neither.
func (c *Client) TokenSettings(ctx context.Context, fortURL string) (issuer, keys string, err error) {
	status, body, err := c.call(ctx, http.MethodGet, fortURL+"/api/discovery", "", nil)
	if status == http.StatusNotFound {
		return "", "", nil
	}
	if err != nil {
		return "", "", fmt.Errorf("fort discovery failed: %w", err)
	}
	d, err := wire.Discovery(body)
	if err != nil {
		return "", "", fmt.Errorf("invalid fort discovery JSON: %w", err)
	}
	issuer = strings.TrimSpace(d.Oidc.IssuerUrl)
	if checkAddress(issuer, true) != nil {
		return "", "", nil
	}
	// The issuer alone is of use too.
	if p, err := c.discoverProvider(ctx, issuer, true); err == nil && p.Issuer == issuer && checkAddress(p.JWKSURI, true) == nil {
		keys = p.JWKSURI
	}
	return issuer, keys, nil
}

// checkAddress accepts https, and http only with allowHTTP, also for this machine: an
// issuer on https has all of its endpoints there, as TLS is what tells whose answer it
// is. See Subject.
func checkAddress(raw string, allowHTTP bool) error {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" {
		return errors.New("not a valid address")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && allowHTTP) {
		return errors.New("must be an https address")
	}
	return nil
}

// browserProvider reads the configuration of exactly this issuer. Nothing may be sent
// to the endpoints of another one. JWKSURI is set only for an issuer on plain http,
// whose ID tokens need their signature checked.
func (c *Client) browserProvider(ctx context.Context, issuer string) (Provider, error) {
	if err := checkAddress(issuer, true); err != nil {
		return Provider{}, fmt.Errorf("issuer_url: %w", err)
	}
	p, err := c.discoverProvider(ctx, issuer, true)
	if err != nil {
		return Provider{}, err
	}
	if p.Issuer != issuer {
		return Provider{}, errors.New("the OpenID configuration is of another issuer")
	}
	plain := isPlainHTTP(issuer)
	for _, e := range []string{p.AuthorizationEndpoint, p.TokenEndpoint} {
		if err := checkAddress(e, plain); err != nil {
			return Provider{}, fmt.Errorf("OIDC endpoint: %w", err)
		}
	}
	if checkAddress(p.RevocationEndpoint, plain) != nil {
		p.RevocationEndpoint = "" // optional
	}
	if !plain {
		p.JWKSURI = "" // not needed
	} else if err := checkAddress(p.JWKSURI, true); err != nil {
		return Provider{}, fmt.Errorf("jwks_uri: %w", err)
	}
	return p, nil
}

// BeginBrowser is Begin for the web server. Its own configuration names fortURL, which
// may be plain http, and so may the provider that the fort names: the page warns of it.
func (c *Client) BeginBrowser(ctx context.Context, fortURL, redirect string) (domain.Login, error) {
	cfg, err := c.discoverFort(ctx, strings.TrimRight(fortURL, "/"), redirect)
	if err != nil {
		return domain.Login{}, err
	}
	p, err := c.browserProvider(ctx, cfg.IssuerURL)
	if err != nil {
		return domain.Login{}, err
	}
	l, err := newLogin(cfg, p)
	l.JWKSURI = p.JWKSURI
	return l, err
}

// RefreshBrowser is Refresh for a session that BeginBrowser began. The refresh token
// goes out only once the issuer has named itself again.
func (c *Client) RefreshBrowser(ctx context.Context, l domain.Login, refreshToken string) (t domain.Tokens, refused bool, err error) {
	p, err := c.browserProvider(ctx, l.Issuer)
	if err != nil {
		return t, false, err
	}
	if p.JWKSURI == "" {
		return c.refresh(ctx, p, l.ClientID, refreshToken, "")
	}
	err = c.signedTokens(ctx, p.JWKSURI, func() (string, error) {
		var err error
		t, refused, err = c.refresh(ctx, p, l.ClientID, refreshToken, "")
		return t.IDToken, err
	})
	if err != nil {
		// A wrong signature ends the session: its refresh token is used up.
		return domain.Tokens{}, refused || errors.Is(err, errSignature), err
	}
	return t, false, nil
}

// audience is a string or a list of them.
type audience []string

func (a *audience) UnmarshalJSON(b []byte) error {
	var one string
	if json.Unmarshal(b, &one) == nil {
		*a = audience{one}
		return nil
	}
	return json.Unmarshal(b, (*[]string)(a))
}

// Subject checks an ID token's claims (OpenID Connect Core 3.1.3.7) and returns its
// subject. Only for a token that came straight from the provider's token endpoint, by
// Exchange or RefreshBrowser: there TLS stands in for the signature (step 6), and for an
// issuer on plain http those two checked the signature.
// Never call it with a token that a browser sent.
func (c *Client) Subject(l domain.Login, idToken string, nonce bool) (string, error) {
	parts := strings.Split(idToken, ".")
	if len(parts) != 3 {
		return "", errors.New("not an ID token")
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return "", errors.New("unreadable ID token")
	}
	var claims struct {
		Iss   string   `json:"iss"`
		Sub   string   `json:"sub"`
		Aud   audience `json:"aud"`
		Azp   string   `json:"azp"`
		Nonce string   `json:"nonce"`
		Exp   float64  `json:"exp"`
	}
	if json.Unmarshal(raw, &claims) != nil {
		return "", errors.New("unreadable ID token")
	}
	switch {
	case l.Issuer == "" || claims.Iss != l.Issuer:
		return "", errors.New("the ID token is of another issuer")
	case !slices.Contains(claims.Aud, l.ClientID):
		return "", errors.New("the ID token is for another client")
	case claims.Azp != l.ClientID && (claims.Azp != "" || len(claims.Aud) > 1):
		return "", errors.New("the ID token was issued to another client")
	case int64(claims.Exp) <= time.Now().Add(-clockSkew).Unix():
		return "", errors.New("the ID token has expired")
	case nonce && (l.Nonce == "" || claims.Nonce != l.Nonce):
		return "", errors.New("the ID token is of another sign-in")
	case strings.TrimSpace(claims.Sub) == "":
		return "", errors.New("the ID token names nobody")
	}
	return claims.Sub, nil
}

// Revoke ends a refresh token (RFC 7009). Without a revocation endpoint it does nothing.
func (c *Client) Revoke(ctx context.Context, l domain.Login, refreshToken string) error {
	if l.RevocationEndpoint == "" || refreshToken == "" {
		return nil
	}
	_, _, err := c.call(ctx, http.MethodPost, l.RevocationEndpoint, "", url.Values{
		"token": {refreshToken}, "token_type_hint": {"refresh_token"}, "client_id": {l.ClientID},
	})
	if err != nil {
		return fmt.Errorf("token revocation failed: %w", err)
	}
	return nil
}
