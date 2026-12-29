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

// Offered tells whether the fort's Pylon names an OIDC provider. A Pylon without
// GET /api/discovery has none.
func (c *Client) Offered(ctx context.Context, fortURL string) (bool, error) {
	status, body, err := c.call(ctx, http.MethodGet, fortURL+"/api/discovery", "", nil)
	if status == http.StatusNotFound {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("fort discovery failed: %w", err)
	}
	d, err := wire.Discovery(body)
	return err == nil && strings.TrimSpace(d.Oidc.ClientId) != "" && strings.TrimSpace(d.Oidc.IssuerUrl) != "", nil
}

// BeginBrowser is Begin for the web server. Its own configuration names fortURL,
// which may be plain http on a container network; the provider's addresses may not.
func (c *Client) BeginBrowser(ctx context.Context, fortURL, redirect string) (domain.Login, error) {
	l, err := c.begin(ctx, strings.TrimRight(fortURL, "/"), redirect)
	if err == nil && strings.TrimRight(l.Issuer, "/") != strings.TrimRight(l.IssuerURL, "/") {
		return domain.Login{}, errors.New("the OpenID configuration is of another issuer")
	}
	return l, err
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
// subject. Only for a token that came straight from the provider's token endpoint:
// there TLS, which CheckEndpoint insists on, stands in for the signature (step 6).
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
	case claims.Azp != "" && claims.Azp != l.ClientID:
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
