// SPDX-License-Identifier: Apache-2.0

package oidc

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

func TestPKCE(t *testing.T) {
	a, b := NewPKCE(), NewPKCE()
	if a.Verifier == b.Verifier || a.State == b.State || a.Nonce == b.Nonce || len(a.Verifier) < 43 {
		t.Error("not random, or too short")
	}
	sum := sha256.Sum256([]byte(a.Verifier))
	if a.Challenge != base64.RawURLEncoding.EncodeToString(sum[:]) {
		t.Error("the challenge isn't S256 of the verifier")
	}
	raw, err := AuthorizationURL(Provider{AuthorizationEndpoint: "https://id.example/auth?tenant=1"}, Config{ClientID: "c", RedirectURI: "workfort://auth/callback"}, a)
	u, _ := url.Parse(raw)
	if q := u.Query(); err != nil || q.Get("tenant") != "1" || q.Get("state") != a.State || q.Get("code_challenge_method") != "S256" || strings.Contains(raw, a.Verifier) {
		t.Errorf("%s, %v", raw, err)
	}
}

func TestCallback(t *testing.T) {
	const cb = "workfort://auth/callback"
	if code, err := ParseCallback(cb+"?code=abc&state=s", "s"); err != nil || code != "abc" {
		t.Errorf("control: %q %v", code, err)
	}
	for _, bad := range []string{"", "?state=s", "?code=abc", "?code=abc&state=", "?code=abc&state=S", "?error=access_denied&state=s", "?code=&state=s", "?code=abc%zz&state=t"} {
		if _, err := ParseCallback(cb+bad, "s"); err == nil {
			t.Errorf("%q was accepted", bad)
		} else if strings.Contains(err.Error(), "abc") {
			t.Errorf("the error quotes the code: %v", err)
		}
	}
}

func TestEndpoints(t *testing.T) {
	for raw, ok := range map[string]bool{
		"https://fort.example": true, "https://fort.example/": true, "http://127.0.0.1:1": true, "http://localhost:1": true,
		"http://fort.example": false, "ftp://fort.example": false, "": false, "https://": false, "javascript:alert(1)": false, "https://user:pass@fort.example": false,
		// Only what a user enters may leave the scheme out: see fortAddress.
		"fort.example": false, "fort.example:8443": false, "localhost:1": false,
	} {
		if _, err := CheckEndpoint(raw, false); (err == nil) != ok {
			t.Errorf("%q: %v", raw, err)
		}
		// Consent is to plain http only.
		if _, err := CheckEndpoint(raw, true); (err == nil) != (ok || raw == "http://fort.example") {
			t.Errorf("%q with consent: %v", raw, err)
		}
	}
}

func TestFortAddress(t *testing.T) {
	for raw, want := range map[string]string{
		"acme.workfort.app":               "https://acme.workfort.app",
		" acme.workfort.app\n":            "https://acme.workfort.app",
		"Acme.WorkFort.app":               "https://acme.workfort.app",
		"acme.workfort.app/":              "https://acme.workfort.app",
		"acme.workfort.app:8443":          "https://acme.workfort.app:8443",
		"acme.workfort.app:8443/":         "https://acme.workfort.app:8443",
		"acme.workfort.app/fort/":         "https://acme.workfort.app/fort",
		"https://acme.workfort.app":       "https://acme.workfort.app",
		"https://acme.workfort.app:8443/": "https://acme.workfort.app:8443",
		"localhost:8080":                  "https://localhost:8080",
		"127.0.0.1:8080":                  "https://127.0.0.1:8080",
		"[::1]:8080":                      "https://[::1]:8080",
		"http://localhost:8080":           "http://localhost:8080",
		"http://127.0.0.1:8080/":          "http://127.0.0.1:8080",
		"http://[::1]:8080":               "http://[::1]:8080",
		"http://acme.workfort.app/":       "http://acme.workfort.app",
	} {
		if got, bare, err := fortAddress(raw); err != nil || got != want || bare == strings.Contains(raw, "://") {
			t.Errorf("%q: %q %v, want %q", raw, got, err, want)
		}
	}
	for _, raw := range []string{"", " ", "/", "https://", ":8443", "https://:8443", "://acme.workfort.app",
		"ftp://acme.workfort.app", "workfort://auth", "javascript:alert(1)", "mailto:a@acme.workfort.app", "acme workfort.app", "acme.workfort.app:port",
		"user@acme.workfort.app", "user:pass@acme.workfort.app", "https://user:pass@acme.workfort.app",
		"acme.workfort.app?q=1", "acme.workfort.app?", "acme.workfort.app#a", "https://acme.workfort.app/?q=1", "https://acme.workfort.app/#a",
		"acme.workfort.app?next=https://other.example"} {
		if got, _, err := fortAddress(raw); err == nil {
			t.Errorf("%q was accepted as %q", raw, got)
		}
	}
}

// TestBeginBareHost: a host name is asked over https, on its own port, and what the fort
// says about its issuer still needs a scheme.
func TestBeginBareHost(t *testing.T) {
	issuer := "https://id.workfort.app"
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/discovery":
			fmt.Fprintf(w, `{"oidc":{"issuer_url":%q,"client_id":"scope-app"}}`, issuer)
		case "/.well-known/openid-configuration":
			fmt.Fprint(w, `{"authorization_endpoint":"https://id.workfort.app/authorize","token_endpoint":"https://id.workfort.app/token"}`)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	var dialed []string
	tr := srv.Client().Transport.(*http.Transport).Clone()
	tr.TLSClientConfig.ServerName = "example.com" // the test certificate's
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		dialed = append(dialed, addr)
		return (&net.Dialer{}).DialContext(ctx, network, srv.Listener.Addr().String())
	}
	c := &Client{&http.Client{Transport: tr}}

	for raw, want := range map[string][2]string{
		"acme.workfort.app":       {"https://acme.workfort.app", "acme.workfort.app:443"},
		"beta.workfort.app:8443/": {"https://beta.workfort.app:8443", "beta.workfort.app:8443"},
	} {
		dialed = nil
		l, err := c.Begin(context.Background(), raw, "workfort://auth/callback", false)
		if err != nil {
			t.Errorf("%s: %v", raw, err)
			continue
		}
		if l.ServerURL != want[0] || dialed[0] != want[1] || !strings.HasPrefix(l.AuthURL, "https://id.workfort.app/authorize?") {
			t.Errorf("%s: server %q, asked %v, page %q", raw, l.ServerURL, dialed, l.AuthURL)
		}
	}

	issuer = "id.workfort.app"
	if _, err := c.Begin(context.Background(), "acme.workfort.app", "workfort://auth/callback", false); err == nil || !strings.Contains(err.Error(), "issuer_url") {
		t.Errorf("an issuer without a scheme: %v", err)
	}
}

// TestBeginPlainHTTP: what needs the user's consent, and what no consent allows.
func TestBeginPlainHTTP(t *testing.T) {
	const system = "workfort://auth/callback"
	var issuer, token string
	serve := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/discovery":
			fmt.Fprintf(w, `{"oidc":{"issuer_url":%q,"client_id":"scope-app"}}`, issuer)
		case "/.well-known/openid-configuration":
			fmt.Fprintf(w, `{"authorization_endpoint":%q,"token_endpoint":%q}`, issuer+"/authorize", token)
		}
	})
	secure, plain := httptest.NewTLSServer(serve), httptest.NewServer(serve)
	defer secure.Close()
	defer plain.Close()
	var dialed []string
	tr := secure.Client().Transport.(*http.Transport).Clone()
	tr.TLSClientConfig.ServerName = "example.com" // the test certificate's
	tr.DisableKeepAlives = true
	// Names that start with "both" answer on both ports, others on 80 only.
	tr.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		dialed = append(dialed, addr)
		to := plain
		if strings.HasSuffix(addr, ":443") {
			if to = secure; !strings.HasPrefix(addr, "both") {
				return nil, errors.New("refused")
			}
		}
		return (&net.Dialer{}).DialContext(ctx, network, to.Listener.Addr().String())
	}
	c := &Client{&http.Client{Transport: tr}}
	for name, x := range map[string]struct {
		entered, issuer, token string
		agreed                 bool
		server                 string // "": refused
		ask                    string // the http_url of the question
	}{
		"bare, https answers":          {"both.lan", "https://both.id", "https://both.id/t", false, "https://both.lan", ""},
		"bare, https answers, agreed":  {"both.lan", "https://both.id", "https://both.id/t", true, "https://both.lan", ""},
		"bare, http only":              {"fort.lan", "http://id.lan", "http://id.lan/t", false, "", "http://fort.lan"},
		"bare, http only, agreed":      {"fort.lan", "http://id.lan", "http://id.lan/t", true, "http://fort.lan", ""},
		"explicit":                     {"http://fort.lan/", "http://id.lan", "http://id.lan/t", false, "", "http://fort.lan"},
		"explicit, agreed":             {"http://fort.lan/", "http://id.lan", "http://id.lan/t", true, "http://fort.lan", ""},
		"this machine":                 {"http://localhost", "http://127.0.0.1", "http://127.0.0.1/t", false, "http://localhost", ""},
		"this machine, bare":           {"localhost", "http://127.0.0.1", "http://127.0.0.1/t", false, "http://localhost", ""},
		"only the provider":            {"https://both.lan", "http://id.lan", "http://id.lan/t", false, "", "https://both.lan"},
		"only the provider, agreed":    {"https://both.lan", "http://id.lan", "http://id.lan/t", true, "https://both.lan", ""},
		"explicit https is not http":   {"https://fort.lan", "http://id.lan", "http://id.lan/t", true, "", ""},
		"https provider, plain tokens": {"https://both.lan", "https://both.id", "http://id.lan/t", true, "", ""},
	} {
		issuer, token, dialed = x.issuer, x.token, nil
		l, err := c.Begin(context.Background(), x.entered, system, x.agreed)
		var question *domain.HTTPConfirmation
		switch errors.As(err, &question); {
		case x.ask != "":
			host := x.ask[strings.Index(x.ask, "://")+3:]
			if question == nil || question.HTTPURL != x.ask || question.HTTPSURL != "https://"+host || question.Reason == "" {
				t.Errorf("%s: %+v, %v", name, question, err)
			}
		case question != nil || (err == nil) != (x.server != "") || l.ServerURL != x.server:
			t.Errorf("%s: %+v, %v", name, l, err)
		}
		if !strings.Contains(x.entered, "://") && !strings.HasSuffix(dialed[0], ":443") {
			t.Errorf("%s: asked %v, want https first", name, dialed)
		}
	}
}

func TestExpiry(t *testing.T) {
	token := func(claims string) string {
		return "h." + base64.RawURLEncoding.EncodeToString([]byte(claims)) + ".s"
	}
	for name, x := range map[string]struct {
		token string
		want  bool
	}{
		"past": {token(`{"exp":1}`), true}, "far": {token(`{"exp":4102444800}`), false}, "none": {token(`{}`), false},
		"opaque": {"abc", false}, "garbage": {"a.!.c", false},
	} {
		if got := New().ExpiresWithin(x.token, time.Minute); got != x.want {
			t.Errorf("%s: %v", name, got)
		}
	}
}

func TestTry(t *testing.T) {
	var asked []string
	ask := func(status int) error {
		asked = nil
		return try(domain.Tokens{IDToken: "id", AccessToken: "access"}, func(b string) (int, error) {
			asked = append(asked, b)
			return status, errors.New("no")
		})
	}
	if ask(401); len(asked) != 2 {
		t.Errorf("after a 401: %v", asked)
	}
	if ask(500); len(asked) != 1 {
		t.Errorf("after a 500: %v", asked)
	}
	if try(domain.Tokens{}, func(string) (int, error) { return 200, nil }) == nil {
		t.Error("no tokens, no error")
	}
}
