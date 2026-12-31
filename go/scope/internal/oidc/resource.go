// SPDX-License-Identifier: Apache-2.0

package oidc

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"
)

// Resource is an API with access tokens of its own, apart from the user's sign-in.
type Resource struct {
	IssuerURL, ClientID string
	// RedirectURI is http://127.0.0.1:<port>/<path>, as registered for the client.
	RedirectURI string
	// Audience is the API (RFC 8707), Scopes what is asked for there.
	Audience string
	Scopes   []string
}

// signInScopes make a provider issue a token for the sign-in too, or keep one.
var signInScopes = []string{"openid", "offline_access"}

// ResourceToken signs the user in with the system's browser and returns an access token
// for r only. It is stored nowhere. Whoever uses it has to check its audience.
func (c *Client) ResourceToken(ctx context.Context, r Resource, browse func(url string) error) (string, error) {
	if r.Audience == "" || len(r.Scopes) == 0 {
		return "", errors.New("no audience or scope to ask for")
	}
	if slices.ContainsFunc(r.Scopes, func(s string) bool { return slices.Contains(signInScopes, s) }) {
		return "", errors.New("a sign-in scope can't be asked for together with an API's")
	}
	issuer, err := CheckEndpoint(r.IssuerURL, true)
	if err != nil {
		return "", fmt.Errorf("issuer_url: %w", err)
	}
	p, err := c.discoverProvider(ctx, issuer, true)
	if err != nil {
		return "", err
	}
	k := NewPKCE()
	page, err := AuthorizationURL(p, Config{ClientID: r.ClientID, RedirectURI: r.RedirectURI, Scopes: r.Scopes}, k)
	if err != nil {
		return "", err
	}
	u, err := url.Parse(page)
	if err != nil {
		return "", errors.New("invalid authorization_endpoint")
	}
	q := u.Query()
	q.Del("nonce") // only for ID tokens
	q.Set("resource", r.Audience)
	u.RawQuery = q.Encode()

	callback, stop, err := awaitCallback(r.RedirectURI, k.State)
	if err != nil {
		return "", err
	}
	defer stop()
	if err := browse(u.String()); err != nil {
		return "", errors.New("the browser didn't open")
	}
	var code string
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case back := <-callback:
		if code, err = ParseCallback(back, k.State); err != nil {
			return "", err
		}
	}
	t, _, err := c.tokens(ctx, p.TokenEndpoint, "", url.Values{
		"grant_type": {"authorization_code"}, "client_id": {r.ClientID}, "redirect_uri": {r.RedirectURI},
		"code": {code}, "code_verifier": {k.Verifier}, "resource": {r.Audience},
	})
	if err != nil {
		return "", fmt.Errorf("token exchange failed: %w", err)
	}
	if t.AccessToken == "" {
		return "", errors.New("the provider returned no access token")
	}
	return t.AccessToken, nil
}

// awaitCallback listens at redirect for the one answer with this state.
func awaitCallback(redirect, state string) (<-chan string, func(), error) {
	u, err := url.Parse(redirect)
	if err != nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" {
		return nil, nil, errors.New("redirect_uri must be http://127.0.0.1:<port>")
	}
	l, err := net.Listen("tcp", u.Host)
	if err != nil {
		return nil, nil, fmt.Errorf("can't listen for the sign-in: %w", err)
	}
	got := make(chan string, 1)
	srv := &http.Server{ReadHeaderTimeout: 2 * time.Second, MaxHeaderBytes: 8 << 10, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Content-Type", "text/plain; charset=utf-8")
		h.Set("Cache-Control", "no-store")
		h.Set("Referrer-Policy", "no-referrer") // the address holds the code
		if r.Method != http.MethodGet || r.Host != u.Host || strings.TrimRight(r.URL.Path, "/") != strings.TrimRight(u.Path, "/") ||
			r.URL.Query().Get("state") != state {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		select {
		case got <- "http://" + u.Host + r.URL.RequestURI():
		default: // it was answered already
		}
		io.WriteString(w, "You can close this tab and return to WorkFort.")
	})}
	go srv.Serve(l)
	return got, func() {
		// The page above still has to arrive.
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if srv.Shutdown(ctx) != nil {
			srv.Close()
		}
	}, nil
}
