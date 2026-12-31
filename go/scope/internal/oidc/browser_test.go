// SPDX-License-Identifier: Apache-2.0

package oidc

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

func TestSubject(t *testing.T) {
	l := domain.Login{Issuer: "https://id.example/", ClientID: "scope", Nonce: "n"}
	for name, x := range map[string]struct {
		change map[string]any
		ok     bool
	}{
		"control":        {nil, true},
		"audience list":  {map[string]any{"aud": []string{"other", "scope"}, "azp": "scope"}, true},
		"list, no party": {map[string]any{"aud": []string{"scope", "other"}}, false},
		"other issuer":   {map[string]any{"iss": "https://id.example"}, false},
		"other audience": {map[string]any{"aud": "other"}, false},
		"no audience":    {map[string]any{"aud": nil}, false},
		"other party":    {map[string]any{"aud": []string{"scope", "other"}, "azp": "other"}, false},
		"expired":        {map[string]any{"exp": time.Now().Add(-2 * time.Minute).Unix()}, false},
		"no expiry":      {map[string]any{"exp": nil}, false},
		"other nonce":    {map[string]any{"nonce": "m"}, false},
		"no nonce":       {map[string]any{"nonce": nil}, false},
		"nobody":         {map[string]any{"sub": " "}, false},
	} {
		claims := map[string]any{"iss": l.Issuer, "aud": "scope", "sub": "alice", "nonce": "n", "exp": time.Now().Add(time.Hour).Unix()}
		maps.Copy(claims, x.change)
		b, _ := json.Marshal(claims)
		sub, err := New().Subject(l, "h."+base64.RawURLEncoding.EncodeToString(b)+".s", true)
		if (err == nil) != x.ok || x.ok && sub != "alice" {
			t.Errorf("%s: %q, %v", name, sub, err)
		}
	}
	for _, bad := range []string{"", "opaque", "a.!.c", "a.e30.c"} {
		if _, err := New().Subject(l, bad, false); err == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
}

// provider is an OIDC provider, and a Pylon that names it.
type provider struct {
	*httptest.Server
	named, issuer, token, revoke string // "": the right ones
	jwks                         string
	idToken                      func() string // nil: none
	keys                         func() any
	posts                        atomic.Int32
}

func newProvider(t *testing.T) (*provider, *Client) { return startProvider(t, httptest.NewTLSServer) }

func startProvider(t *testing.T, start func(http.Handler) *httptest.Server) (*provider, *Client) {
	p := &provider{}
	or := func(v, other string) string {
		if v == "" {
			return other
		}
		return v
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/discovery", func(w http.ResponseWriter, _ *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"oidc": map[string]any{"issuer_url": or(p.named, p.URL), "client_id": "c"}})
	})
	mux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"issuer": or(p.issuer, p.URL), "authorization_endpoint": p.URL + "/a",
			"token_endpoint": or(p.token, p.URL+"/t"), "revocation_endpoint": or(p.revoke, p.URL+"/r"), "jwks_uri": or(p.jwks, p.URL+"/k")})
	})
	mux.HandleFunc("POST /t", func(w http.ResponseWriter, _ *http.Request) {
		p.posts.Add(1)
		answer := map[string]any{"access_token": "a"}
		if p.idToken != nil {
			answer["id_token"] = p.idToken()
		}
		json.NewEncoder(w).Encode(answer)
	})
	mux.HandleFunc("GET /k", func(w http.ResponseWriter, _ *http.Request) {
		if p.keys == nil {
			http.Error(w, "down", http.StatusBadGateway)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"keys": p.keys()})
	})
	p.Server = start(mux)
	t.Cleanup(p.Close)
	c := New()
	c.http.Transport = p.Client().Transport
	return p, c
}

const callback = "https://fort.example/auth/callback"

func TestBeginBrowser(t *testing.T) {
	ctx := context.Background()
	p, c := newProvider(t)
	l, err := c.BeginBrowser(ctx, p.URL, callback)
	if err != nil || l.Nonce == "" || l.Verifier == "" || l.State == "" || l.Issuer != p.URL || l.RevocationEndpoint != p.URL+"/r" || l.JWKSURI != "" {
		t.Fatalf("control: %+v, %v", l, err)
	}
	p.revoke = "http://127.0.0.1/r"
	if l, err := c.BeginBrowser(ctx, p.URL, callback); err != nil || l.RevocationEndpoint != "" {
		t.Errorf("tokens would go to a plain http address: %v", err)
	}
	for name, change := range map[string]func(){
		"a slash more":           func() { p.issuer = p.URL + "/" },
		"a slash less":           func() { p.named = p.URL + "/" },
		"another issuer":         func() { p.issuer = "https://other.example" },
		"a plain token endpoint": func() { p.token = "http://127.0.0.1/t" },
		"an issuer with a user":  func() { p.named = strings.Replace(p.URL, "://", "://me@", 1) },
	} {
		p.named, p.issuer, p.token = "", "", ""
		change()
		if _, err := c.BeginBrowser(ctx, p.URL, callback); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	p.named, p.issuer, p.token = "", "", ""
	if _, err := New().BeginBrowser(ctx, p.URL, callback); err == nil {
		t.Error("an unknown certificate was accepted")
	}
	if n := p.posts.Load(); n != 0 {
		t.Errorf("%d POSTs", n)
	}
}

func TestRefreshBrowser(t *testing.T) {
	ctx := context.Background()
	p, c := newProvider(t)
	l, err := c.BeginBrowser(ctx, p.URL, callback)
	if err != nil {
		t.Fatal(err)
	}
	for _, issuer := range []string{p.URL + "/", "https://other.example"} {
		p.issuer = issuer
		if _, refused, err := c.RefreshBrowser(ctx, l, "refresh"); err == nil || refused {
			t.Errorf("issuer %s: %v, %v", issuer, refused, err)
		}
	}
	p.issuer, p.token = "", "http://127.0.0.1/t"
	if _, _, err := c.RefreshBrowser(ctx, l, "refresh"); err == nil {
		t.Error("the refresh token would go to a plain http address")
	}
	if n := p.posts.Load(); n != 0 {
		t.Errorf("the refresh token went out %d times", n)
	}
	p.token = ""
	if _, _, err := c.RefreshBrowser(ctx, l, "refresh"); err != nil || p.posts.Load() != 1 {
		t.Errorf("control: %v", err)
	}
}

func TestTokenSettings(t *testing.T) {
	ctx := context.Background()
	p, c := newProvider(t)
	check := func(what, fort, issuer, keys string) {
		t.Helper()
		if i, k, err := c.TokenSettings(ctx, fort); i != issuer || k != keys || err != nil {
			t.Errorf("%s: %q, %q, %v", what, i, k, err)
		}
	}
	check("issuer and keys", p.URL, p.URL, p.URL+"/k")
	check("a Pylon without discovery", p.URL+"/none", "", "")
	p.jwks = "ftp://127.0.0.1/k"
	check("keys at no web address", p.URL, p.URL, "")
	p.jwks, p.issuer = "", "https://other.example"
	check("the configuration of another issuer", p.URL, p.URL, "")
	p.issuer, p.named = "", "ftp://127.0.0.1"
	check("an issuer that is no web address", p.URL, "", "")
	p.Close()
	if _, _, err := c.TokenSettings(ctx, p.URL); err == nil {
		t.Error("no error for a fort that doesn't answer")
	}
}

func TestOffered(t *testing.T) {
	ctx := context.Background()
	p, c := newProvider(t)
	if ok, err := c.Offered(ctx, p.URL); !ok || err != nil {
		t.Errorf("offered: %v, %v", ok, err)
	}
	if ok, err := c.Offered(ctx, p.URL+"/none"); ok || err != nil {
		t.Errorf("a Pylon without discovery: %v, %v", ok, err)
	}
	p.named = "http://127.0.0.1"
	if ok, err := c.Offered(ctx, p.URL); !ok || err != nil {
		t.Errorf("a provider on plain http: %v, %v", ok, err)
	}
	p.named = "ftp://127.0.0.1"
	if ok, err := c.Offered(ctx, p.URL); ok || err != nil {
		t.Errorf("a provider that is no web address: %v, %v", ok, err)
	}
}
