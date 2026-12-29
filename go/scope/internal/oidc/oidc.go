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
	"github.com/Work-Fort/Scope/go/scope/internal/netx"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

var defaultScopes = []string{"openid", "profile", "email", "groups", "offline_access"}

const maxAnswer = 16 << 20

// Client talks to forts, their providers and their Sharkfin.
type Client struct{ http *http.Client }

func New() *Client { return &Client{netx.Client(15 * time.Second)} }

// Config is a fort's public client.
type Config struct {
	ServerURL, IssuerURL, ClientID, RedirectURI string
	Scopes                                      []string
}

// PKCE is one sign-in attempt's secrets.
type PKCE struct{ Verifier, Challenge, State, Nonce string }

// Provider is the part of the OpenID configuration Scope uses.
type Provider struct {
	Issuer                string `json:"issuer"`
	AuthorizationEndpoint string `json:"authorization_endpoint"`
	TokenEndpoint         string `json:"token_endpoint"`
	RevocationEndpoint    string `json:"revocation_endpoint"`
}

// try calls f with the ID token and, after a 401, with the access token.
func try(t domain.Tokens, f func(bearer string) (status int, err error)) error {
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
func (c *Client) call(ctx context.Context, method, target, bearer string, form url.Values) (int, []byte, error) {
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
	resp, err := c.http.Do(req)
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

// fortAddress takes what a user enters for a fort: a host name, which means https, or a
// URL that CheckEndpoint accepts.
func fortAddress(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" {
		return "", errors.New("not a valid address")
	}
	u.Host = strings.ToLower(u.Host)
	return CheckEndpoint(u.String())
}

// discoverFort reads a fort's sign-in configuration from Pylon's
// GET /api/discovery. IssuerURL is as Pylon has it: check it before it is used.
func (c *Client) discoverFort(ctx context.Context, fortURL, redirect string) (Config, error) {
	fail := func(err error) (Config, error) { return Config{}, err }
	_, body, err := c.call(ctx, http.MethodGet, fortURL+"/api/discovery", "", nil)
	if err != nil {
		return fail(fmt.Errorf("fort discovery failed: %w", err))
	}
	d, err := wire.Discovery(body)
	if err != nil {
		return fail(fmt.Errorf("invalid fort discovery JSON: %w", err))
	}
	cfg := Config{ServerURL: fortURL, IssuerURL: strings.TrimSpace(d.Oidc.IssuerUrl), ClientID: strings.TrimSpace(d.Oidc.ClientId),
		RedirectURI: redirect, Scopes: d.Oidc.Scopes}
	if cfg.ClientID == "" || cfg.IssuerURL == "" {
		return fail(errors.New("fort discovery missing required oidc.issuer_url or oidc.client_id"))
	}
	if len(cfg.Scopes) == 0 {
		cfg.Scopes = defaultScopes
	}
	if !slices.Contains(cfg.Scopes, "offline_access") {
		cfg.Scopes = append(slices.Clone(cfg.Scopes), "offline_access")
	}
	return cfg, nil
}

// discoverProvider reads the issuer's OpenID configuration.
func (c *Client) discoverProvider(ctx context.Context, issuer string) (Provider, error) {
	var p Provider
	_, body, err := c.call(ctx, http.MethodGet, strings.TrimRight(issuer, "/")+"/.well-known/openid-configuration", "", nil)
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
	if _, err := CheckEndpoint(p.RevocationEndpoint); err != nil {
		p.RevocationEndpoint = "" // optional
	}
	return p, nil
}

func (c *Client) tokens(ctx context.Context, endpoint, secret string, form url.Values) (domain.Tokens, int, error) {
	if secret = strings.TrimSpace(secret); secret != "" {
		form.Set("client_secret", secret) // client_secret_post
	}
	var t domain.Tokens
	status, body, err := c.call(ctx, http.MethodPost, endpoint, "", form)
	if err != nil {
		return t, status, err
	}
	var answer struct {
		AccessToken  string `json:"access_token"`
		IDToken      string `json:"id_token"`
		RefreshToken string `json:"refresh_token"`
	}
	if json.Unmarshal(body, &answer) != nil {
		return t, status, errors.New("invalid OIDC token JSON")
	}
	t = domain.Tokens(answer)
	if t.Preferred() == "" {
		return t, status, errors.New("OIDC response contained neither id_token nor access_token")
	}
	return t, status, nil
}

// Begin looks a fort up and prepares a sign-in to it.
func (c *Client) Begin(ctx context.Context, fortURL, redirect string) (domain.Login, error) {
	base, err := fortAddress(fortURL)
	if err != nil {
		return domain.Login{}, fmt.Errorf("fort address: %w", err)
	}
	cfg, err := c.discoverFort(ctx, base, redirect)
	if err != nil {
		return domain.Login{}, err
	}
	if cfg.IssuerURL, err = CheckEndpoint(cfg.IssuerURL); err != nil {
		return domain.Login{}, fmt.Errorf("issuer_url: %w", err)
	}
	p, err := c.discoverProvider(ctx, cfg.IssuerURL)
	if err != nil {
		return domain.Login{}, err
	}
	return newLogin(cfg, p)
}

// newLogin begins an attempt at p.
func newLogin(cfg Config, p Provider) (domain.Login, error) {
	pkce := NewPKCE()
	authURL, err := AuthorizationURL(p, cfg, pkce)
	if err != nil {
		return domain.Login{}, err
	}
	return domain.Login{ServerURL: cfg.ServerURL, IssuerURL: cfg.IssuerURL, ClientID: cfg.ClientID, RedirectURI: cfg.RedirectURI,
		AuthURL: authURL, TokenEndpoint: p.TokenEndpoint, State: pkce.State, Verifier: pkce.Verifier,
		Issuer: p.Issuer, Nonce: pkce.Nonce, RevocationEndpoint: p.RevocationEndpoint}, nil
}

// Code returns the code of l's callback.
func (c *Client) Code(l domain.Login, callback string) (string, error) {
	return ParseCallback(callback, l.State)
}

// Exchange turns a code into tokens. secret is for confidential clients (the
// single host version); public ones pass "".
func (c *Client) Exchange(ctx context.Context, l domain.Login, code, secret string) (domain.Tokens, error) {
	t, _, err := c.tokens(ctx, l.TokenEndpoint, secret, url.Values{
		"grant_type": {"authorization_code"}, "client_id": {l.ClientID}, "redirect_uri": {l.RedirectURI},
		"code": {code}, "code_verifier": {l.Verifier},
	})
	if err != nil {
		return t, fmt.Errorf("OIDC token exchange failed: %w", err)
	}
	return t, nil
}

// Refresh gets new tokens from the issuer. refused is true when it turned the
// refresh token down for good, rather than being unreachable.
func (c *Client) Refresh(ctx context.Context, issuer, clientID, refreshToken, secret string) (t domain.Tokens, refused bool, err error) {
	p, err := c.discoverProvider(ctx, issuer)
	if err != nil {
		return t, false, err
	}
	return c.refresh(ctx, p, clientID, refreshToken, secret)
}

func (c *Client) refresh(ctx context.Context, p Provider, clientID, refreshToken, secret string) (t domain.Tokens, refused bool, err error) {
	t, status, err := c.tokens(ctx, p.TokenEndpoint, secret, url.Values{
		"grant_type": {"refresh_token"}, "client_id": {clientID}, "refresh_token": {refreshToken},
	})
	if err != nil {
		return t, status == http.StatusBadRequest || status == http.StatusUnauthorized, fmt.Errorf("OIDC token refresh failed: %w", err)
	}
	return t, false, nil
}

// Services lists a fort's services for the tokens' user.
func (c *Client) Services(ctx context.Context, fortURL string, t domain.Tokens) (s []domain.TrackedService, err error) {
	err = try(t, func(bearer string) (int, error) {
		status, body, err := c.call(ctx, http.MethodGet, fortURL+"/api/services", bearer, nil)
		if err != nil {
			return status, fmt.Errorf("Pylon services request failed: %w", err)
		}
		o, err := wire.ParseObject(body)
		if err != nil {
			return status, errors.New("invalid Pylon services JSON")
		}
		s, err = wire.Services(o)
		return status, err
	})
	return s, err
}

const sessionPath = "/api/v1/auth/session"

// NewSession exchanges the OIDC tokens for a revocable Sharkfin session.
func (c *Client) NewSession(ctx context.Context, serverURL string, t domain.Tokens) (domain.SharkfinSession, error) {
	var s domain.SharkfinSession
	err := try(t, func(bearer string) (int, error) {
		status, body, err := c.call(ctx, http.MethodPost, serverURL+sessionPath, bearer, nil)
		if err != nil {
			return status, fmt.Errorf("Sharkfin session exchange failed: %w", err)
		}
		r, err := wire.CreatedSession(body)
		if err != nil {
			return status, fmt.Errorf("invalid Sharkfin session JSON: %w", err)
		}
		s = domain.SharkfinSession{Token: r.Token, ExpiresAt: r.ExpiresAt, Identity: wire.Identity(r.Identity)}
		return status, nil
	})
	return s, err
}

// CheckSession asks Sharkfin whether token still counts. valid is false only
// when it said 401; anything else that isn't an answer is an error.
func (c *Client) CheckSession(ctx context.Context, serverURL, token string) (s domain.SharkfinSession, valid bool, err error) {
	status, body, err := c.call(ctx, http.MethodGet, serverURL+sessionPath, token, nil)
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
func (c *Client) RevokeSession(ctx context.Context, serverURL, token string) error {
	status, _, err := c.call(ctx, http.MethodDelete, serverURL+sessionPath, token, nil)
	if err != nil && status != http.StatusUnauthorized {
		return fmt.Errorf("session revoke failed: %w", err)
	}
	return nil
}

// ExpiresWithin reads a JWT's exp without verifying it: the token is ours, this
// only decides whether to refresh it first. Opaque tokens never expire here.
func (c *Client) ExpiresWithin(token string, d time.Duration) bool {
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
