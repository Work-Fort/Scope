// SPDX-License-Identifier: Apache-2.0

// Package passport asks a fort's sign-in service (Passport) about session cookies.
package passport

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/netx"
)

// Client verifies sessions. It keeps nothing.
type Client struct {
	Log  *slog.Logger // nil: slog.Default()
	http *http.Client
}

func New() *Client { return &Client{http: netx.Client(15 * time.Second)} }

func (c *Client) log() *slog.Logger { return cmp.Or(c.Log, slog.Default()) }

// CloseIdle closes the connections that no request uses.
func (c *Client) CloseIdle() { c.http.CloseIdleConnections() }

// ask sends the caller's cookie along. status 0: no usable answer.
func (c *Client) ask(ctx context.Context, url, cookie string, out any) (status int) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return 0
	}
	req.Header.Set("Cookie", cookie)
	resp, err := c.http.Do(req)
	if err != nil {
		c.log().Warn("sign-in service unreachable", "error", err)
		return 0
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 == 2 && json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(out) != nil {
		return 0
	}
	return resp.StatusCode
}

// Session is whose session cookie holds: else domain.ErrSignedOut, or
// domain.ErrUnavailable for anything that doesn't tell.
func (c *Client) Session(ctx context.Context, signIn, cookie string) (userID, role string, err error) {
	var who struct {
		Session json.RawMessage `json:"session"`
		User    struct {
			ID   string `json:"id"`
			Role string `json:"role"`
		} `json:"user"`
	}
	// A revoked session must not live on in its signed cache cookie.
	status := c.ask(ctx, signIn+"/v1/get-session?disableCookieCache=true", cookie, &who)
	switch {
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		return "", "", domain.ErrSignedOut
	case status/100 != 2:
		return "", "", domain.ErrUnavailable
	case !bytes.HasPrefix(who.Session, []byte("{")):
		return "", "", domain.ErrSignedOut
	}
	return who.User.ID, who.User.Role, nil
}

// Token exchanges the cookie for the user's token. The errors are Session's.
func (c *Client) Token(ctx context.Context, signIn, cookie string) (string, error) {
	var answer struct {
		Token string `json:"token"`
	}
	status := c.ask(ctx, signIn+"/v1/token", cookie, &answer)
	if status/100 == 2 && answer.Token != "" {
		return answer.Token, nil
	}
	if status != 0 {
		c.log().Warn("token exchange failed", "status", status)
	}
	if status == 0 || status >= 500 {
		return "", domain.ErrUnavailable
	}
	return "", domain.ErrSignedOut
}

// SignOut ends the cookie's session. One that is already gone is fine.
func (c *Client) SignOut(ctx context.Context, signIn, cookie string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, signIn+"/v1/sign-out", nil)
	if err != nil {
		return domain.ErrUnavailable
	}
	req.Header.Set("Cookie", cookie)
	// It checks the origin (CSRF).
	req.Header.Set("Origin", (&url.URL{Scheme: req.URL.Scheme, Host: req.URL.Host}).String())
	resp, err := c.http.Do(req)
	if err != nil {
		c.log().Warn("sign-in service unreachable", "error", err)
		return domain.ErrUnavailable
	}
	resp.Body.Close()
	if resp.StatusCode/100 != 2 && resp.StatusCode != http.StatusUnauthorized {
		c.log().Warn("sign-out failed at the sign-in service", "status", resp.StatusCode)
		return domain.ErrUnavailable
	}
	return nil
}
