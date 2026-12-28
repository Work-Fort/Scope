// SPDX-License-Identifier: Apache-2.0

// Package oidc signs a user in to a fort (authorization code with PKCE) and
// talks to the fort's token and session endpoints.
package oidc

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

var defaultScopes = []string{"openid", "profile", "email", "groups", "offline_access"}

const maxAnswer = 16 << 20

// Config is a fort's public client.
type Config struct {
	ServerURL, IssuerURL, ClientID, RedirectURI string
	Scopes                                      []string
}

// PKCE is one sign-in attempt's secrets.
type PKCE struct{ Verifier, Challenge, State, Nonce string }

// Provider is the part of the OpenID configuration Scope uses.
type Provider struct {
	AuthorizationEndpoint string `json:"authorization_endpoint"`
	TokenEndpoint         string `json:"token_endpoint"`
}

// Tokens is a token endpoint's answer.
type Tokens struct {
	AccessToken  string `json:"access_token"`
	IDToken      string `json:"id_token"`
	RefreshToken string `json:"refresh_token"`
}

// Preferred is the JWT for the fort's services: the ID token, else the access token.
func (t Tokens) Preferred() string {
	if id := strings.TrimSpace(t.IDToken); id != "" {
		return id
	}
	return strings.TrimSpace(t.AccessToken)
}

// Try calls f with the ID token and, after a 401, with the access token.
func (t Tokens) Try(f func(bearer string) (status int, err error)) error {
	err := errors.New("OIDC response contained neither id_token nor access_token")
	for i, bearer := range []string{t.IDToken, t.AccessToken} {
		if bearer == "" || i == 1 && bearer == t.IDToken {
			continue
		}
		var status int
		if status, err = f(bearer); err == nil || status != http.StatusUnauthorized {
			return err
		}
	}
	return err
}

func random(n int) string {
	b := make([]byte, n)
	rand.Read(b) // never fails (crypto/rand)
	return base64.RawURLEncoding.EncodeToString(b)
}

// NewPKCE makes the S256 pair, the state and the nonce of one attempt.
func NewPKCE() PKCE {
	v := random(32)
	sum := sha256.Sum256([]byte(v))
	return PKCE{v, base64.RawURLEncoding.EncodeToString(sum[:]), random(24), random(24)}
}

// AuthorizationURL is the page to open in the system's browser.
func AuthorizationURL(p Provider, c Config, k PKCE) (string, error) {
	u, err := url.Parse(p.AuthorizationEndpoint)
	if err != nil {
		return "", errors.New("invalid authorization_endpoint")
	}
	scopes := c.Scopes
	if len(scopes) == 0 {
		scopes = defaultScopes
	}
	q := u.Query()
	for key, v := range map[string]string{
		"response_type": "code", "client_id": c.ClientID, "redirect_uri": c.RedirectURI,
		"scope": strings.Join(scopes, " "), "state": k.State, "nonce": k.Nonce,
		"code_challenge": k.Challenge, "code_challenge_method": "S256",
	} {
		q.Set(key, v)
	}
	u.RawQuery = q.Encode()
	return u.String(), nil
}

// ParseCallback returns the code of a redirect, whatever its scheme, once its
// state is the expected one.
func ParseCallback(callback, wantState string) (string, error) {
	u, err := url.Parse(callback)
	if err != nil {
		return "", errors.New("invalid callback URL") // not err: it quotes the code
	}
	q := u.Query()
	if e := q.Get("error"); e != "" {
		if d := q.Get("error_description"); d != "" {
			return "", fmt.Errorf("OIDC authorization error: %s (%s)", e, d)
		}
		return "", fmt.Errorf("OIDC authorization error: %s", e)
	}
	switch state := q.Get("state"); {
	case state == "":
		return "", errors.New("missing OIDC state parameter")
	case state != wantState:
		return "", errors.New("OIDC state mismatch")
	}
	code := q.Get("code")
	if code == "" {
		return "", errors.New("missing OIDC authorization code")
	}
	return code, nil
}

// call sends one request. A status other than 2xx is an error, returned with it.
// Errors name the endpoint's path only, and never the answer to a request that
// carried a secret.
func call(ctx context.Context, c *http.Client, method, target, bearer string, form url.Values) (int, []byte, error) {
	var body io.Reader
	if form != nil {
		body = strings.NewReader(form.Encode())
	}
	req, err := http.NewRequestWithContext(ctx, method, target, body)
	if err != nil {
		return 0, nil, errors.New("invalid address")
	}
	if form != nil {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	resp, err := c.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxAnswer))
	if err != nil {
		return resp.StatusCode, nil, err
	}
	if resp.StatusCode/100 != 2 {
		err := fmt.Errorf("%s returned %d", req.URL.Path, resp.StatusCode)
		var oauth struct{ Error string }
		if json.Unmarshal(data, &oauth) == nil && oauth.Error != "" && len(oauth.Error) < 100 {
			err = fmt.Errorf("%w: %s", err, oauth.Error)
		}
		return resp.StatusCode, data, err
	}
	return resp.StatusCode, data, nil
}

// CheckEndpoint accepts https, and http only for this machine, and returns the
// address without a trailing slash.
func CheckEndpoint(raw string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Host == "" || u.User != nil {
		return "", errors.New("not a valid address")
	}
	local := slices.Contains([]string{"127.0.0.1", "::1", "localhost"}, u.Hostname())
	if u.Scheme != "https" && !(u.Scheme == "http" && local) {
		return "", errors.New("must use https")
	}
	return strings.TrimRight(u.String(), "/"), nil
}

// DiscoverFort reads a fort's sign-in configuration from Pylon's
// GET /api/discovery, and the provider's endpoints.
func DiscoverFort(ctx context.Context, c *http.Client, fortURL, redirect string) (Config, Provider, error) {
	fail := func(err error) (Config, Provider, error) { return Config{}, Provider{}, err }
	_, body, err := call(ctx, c, http.MethodGet, fortURL+"/api/discovery", "", nil)
	if err != nil {
		return fail(fmt.Errorf("fort discovery failed: %w", err))
	}
	d, err := wire.Discovery(body)
	if err != nil {
		return fail(fmt.Errorf("invalid fort discovery JSON: %w", err))
	}
	cfg := Config{ServerURL: fortURL, ClientID: strings.TrimSpace(d.Oidc.ClientId), RedirectURI: redirect, Scopes: d.Oidc.Scopes}
	if cfg.ClientID == "" || strings.TrimSpace(d.Oidc.IssuerUrl) == "" {
		return fail(errors.New("fort discovery missing required oidc.issuer_url or oidc.client_id"))
	}
	if cfg.IssuerURL, err = CheckEndpoint(d.Oidc.IssuerUrl); err != nil {
		return fail(fmt.Errorf("issuer_url: %w", err))
	}
	if len(cfg.Scopes) == 0 {
		cfg.Scopes = defaultScopes
	}
	if !slices.Contains(cfg.Scopes, "offline_access") {
		cfg.Scopes = append(slices.Clone(cfg.Scopes), "offline_access")
	}
	p, err := DiscoverProvider(ctx, c, cfg.IssuerURL)
	return cfg, p, err
}

// DiscoverProvider reads the issuer's OpenID configuration.
func DiscoverProvider(ctx context.Context, c *http.Client, issuer string) (Provider, error) {
	var p Provider
	_, body, err := call(ctx, c, http.MethodGet, strings.TrimRight(issuer, "/")+"/.well-known/openid-configuration", "", nil)
	if err != nil {
		return p, fmt.Errorf("OIDC discovery failed: %w", err)
	}
	if json.Unmarshal(body, &p) != nil || p.AuthorizationEndpoint == "" || p.TokenEndpoint == "" {
		return p, errors.New("invalid OIDC discovery JSON")
	}
	// Codes and refresh tokens go there.
	for _, e := range []string{p.AuthorizationEndpoint, p.TokenEndpoint} {
		if _, err := CheckEndpoint(e); err != nil {
			return p, fmt.Errorf("OIDC endpoint: %w", err)
		}
	}
	return p, nil
}

func tokens(ctx context.Context, c *http.Client, p Provider, secret string, form url.Values) (Tokens, int, error) {
	if secret = strings.TrimSpace(secret); secret != "" {
		form.Set("client_secret", secret) // client_secret_post
	}
	var t Tokens
	status, body, err := call(ctx, c, http.MethodPost, p.TokenEndpoint, "", form)
	if err != nil {
		return t, status, err
	}
	if json.Unmarshal(body, &t) != nil {
		return t, status, errors.New("invalid OIDC token JSON")
	}
	if t.Preferred() == "" {
		return t, status, errors.New("OIDC response contained neither id_token nor access_token")
	}
	return t, status, nil
}

// Exchange turns a code into tokens. secret is for confidential clients (the
// single host version); public ones pass "".
func Exchange(ctx context.Context, c *http.Client, p Provider, cfg Config, verifier, code, secret string) (Tokens, error) {
	t, _, err := tokens(ctx, c, p, secret, url.Values{
		"grant_type": {"authorization_code"}, "client_id": {cfg.ClientID}, "redirect_uri": {cfg.RedirectURI},
		"code": {code}, "code_verifier": {verifier},
	})
	if err != nil {
		return t, fmt.Errorf("OIDC token exchange failed: %w", err)
	}
	return t, nil
}

// Refresh gets new tokens. refused is true when the provider turned the refresh
// token down for good, rather than being unreachable.
func Refresh(ctx context.Context, c *http.Client, p Provider, clientID, refreshToken, secret string) (t Tokens, refused bool, err error) {
	t, status, err := tokens(ctx, c, p, secret, url.Values{
		"grant_type": {"refresh_token"}, "client_id": {clientID}, "refresh_token": {refreshToken},
	})
	if err != nil {
		return t, status == http.StatusBadRequest || status == http.StatusUnauthorized, fmt.Errorf("OIDC token refresh failed: %w", err)
	}
	return t, false, nil
}

// Services lists a fort's services with one bearer.
func Services(ctx context.Context, c *http.Client, fortURL, bearer string) ([]domain.TrackedService, int, error) {
	status, body, err := call(ctx, c, http.MethodGet, fortURL+"/api/services", bearer, nil)
	if err != nil {
		return nil, status, fmt.Errorf("Pylon services request failed: %w", err)
	}
	o, err := wire.ParseObject(body)
	if err != nil {
		return nil, status, errors.New("invalid Pylon services JSON")
	}
	s, err := wire.Services(o)
	return s, status, err
}

// Session is a Sharkfin session. Identity is its stored JSON form.
type Session struct{ Token, ExpiresAt, Identity string }

const sessionPath = "/api/v1/auth/session"

// NewSession exchanges the OIDC tokens for a revocable Sharkfin session.
func NewSession(ctx context.Context, c *http.Client, serverURL string, t Tokens) (Session, error) {
	var s Session
	err := t.Try(func(bearer string) (int, error) {
		status, body, err := call(ctx, c, http.MethodPost, serverURL+sessionPath, bearer, nil)
		if err != nil {
			return status, fmt.Errorf("Sharkfin session exchange failed: %w", err)
		}
		r, err := wire.CreatedSession(body)
		if err != nil {
			return status, fmt.Errorf("invalid Sharkfin session JSON: %w", err)
		}
		s = Session{r.Token, r.ExpiresAt, wire.Identity(r.Identity)}
		return status, nil
	})
	return s, err
}

// CheckSession asks Sharkfin whether token still counts. valid is false only
// when it said 401; anything else that isn't an answer is an error.
func CheckSession(ctx context.Context, c *http.Client, serverURL, token string) (s Session, valid bool, err error) {
	status, body, err := call(ctx, c, http.MethodGet, serverURL+sessionPath, token, nil)
	if status == http.StatusUnauthorized {
		return s, false, nil
	}
	if err != nil {
		return s, false, fmt.Errorf("session check failed: %w", err)
	}
	s.Token = token
	// Sharkfin accepted the session, whatever it says about it.
	if r, err := wire.SessionStatus(body); err == nil {
		s.ExpiresAt, s.Identity = r.ExpiresAt, wire.Identity(r.Identity)
	}
	return s, true, nil
}

// RevokeSession ends a Sharkfin session; one that is already gone is fine.
func RevokeSession(ctx context.Context, c *http.Client, serverURL, token string) error {
	status, _, err := call(ctx, c, http.MethodDelete, serverURL+sessionPath, token, nil)
	if err != nil && status != http.StatusUnauthorized {
		return fmt.Errorf("session revoke failed: %w", err)
	}
	return nil
}

// ExpiresWithin reads a JWT's exp without verifying it: the token is ours, this
// only decides whether to refresh it first. Opaque tokens never expire here.
func ExpiresWithin(token string, d time.Duration) bool {
	parts := strings.Split(token, ".")
	if len(parts) < 2 {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err != nil {
		return false
	}
	var claims struct {
		Exp *float64 `json:"exp"`
	}
	if json.Unmarshal(raw, &claims) != nil || claims.Exp == nil {
		return false
	}
	return int64(*claims.Exp) <= time.Now().Add(d).Unix()
}
