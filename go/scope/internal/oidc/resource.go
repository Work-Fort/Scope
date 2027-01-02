// SPDX-License-Identifier: Apache-2.0

package oidc

import (
	"cmp"
	"context"
	_ "embed"
	"errors"
	"fmt"
	"html/template"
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
	// RedirectURI is http://127.0.0.1:<port>/<path>, as registered for the client, or with
	// localhost. Without a port, any free one is used (RFC 8252, section 7.3).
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
	redirect, callback, stop, err := awaitCallback(r.RedirectURI, k.State)
	if err != nil {
		return "", err
	}
	defer stop()
	page, err := AuthorizationURL(p, Config{ClientID: r.ClientID, RedirectURI: redirect, Scopes: r.Scopes}, k)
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
		"grant_type": {"authorization_code"}, "client_id": {r.ClientID}, "redirect_uri": {redirect},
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

// callbackHTML is what the browser shows after the sign-in. What the token is for hasn't
// begun then, so the page must not sound as if it were done.
//
//go:embed callback.html
var callbackHTML string

var callbackPage = template.Must(template.New("").Parse(callbackHTML))

// awaitCallback listens at redirect for the one answer with this state. actual is redirect
// with its port.
func awaitCallback(redirect, state string) (actual string, answer <-chan string, stop func(), err error) {
	u, err := url.Parse(redirect)
	if err != nil || u.Scheme != "http" || u.User != nil || u.Hostname() != "127.0.0.1" && u.Hostname() != "localhost" {
		return "", nil, nil, errors.New("redirect_uri must be on http://127.0.0.1 or http://localhost")
	}
	l, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", cmp.Or(u.Port(), "0")))
	if err != nil {
		return "", nil, nil, fmt.Errorf("can't listen for the sign-in: %w", err)
	}
	_, port, _ := net.SplitHostPort(l.Addr().String())
	u.Host = net.JoinHostPort(u.Hostname(), port)
	got := make(chan string, 1)
	srv := &http.Server{ReadHeaderTimeout: 2 * time.Second, MaxHeaderBytes: 8 << 10, Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("Cache-Control", "no-store")
		h.Set("Referrer-Policy", "no-referrer") // the address holds the code
		if r.Method != http.MethodGet || r.Host != u.Host || strings.TrimRight(r.URL.Path, "/") != strings.TrimRight(u.Path, "/") ||
			r.URL.Query().Get("state") != state {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		back := "http://" + u.Host + r.URL.RequestURI()
		select {
		case got <- back:
		default: // it was answered already
		}
		h.Set("Content-Type", "text/html; charset=utf-8")
		h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
		page := struct{ Title, Text string }{"Sign-in complete", "You can close this tab and return to WorkFort."}
		if _, err := ParseCallback(back, state); err != nil { // the provider refused, or the person did
			page.Title, page.Text = "Sign-in didn't finish", "Close this tab and try again in WorkFort."
		}
		callbackPage.Execute(w, page)
	})}
	go srv.Serve(l)
	return u.String(), got, func() {
		// The page above still has to arrive.
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if srv.Shutdown(ctx) != nil {
			srv.Close()
		}
	}, nil
}
