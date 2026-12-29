// SPDX-License-Identifier: Apache-2.0

package oidc

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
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

func TestBeginBrowser(t *testing.T) {
	issuer := ""
	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)
	defer srv.Close()
	mux.HandleFunc("/api/discovery", func(w http.ResponseWriter, _ *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"oidc": map[string]any{"issuer_url": srv.URL, "client_id": "c"}})
	})
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		json.NewEncoder(w).Encode(map[string]any{"issuer": issuer, "authorization_endpoint": srv.URL + "/a", "token_endpoint": srv.URL + "/t",
			"revocation_endpoint": "http://elsewhere.example/r"})
	})
	ctx := context.Background()
	issuer = srv.URL + "/"
	l, err := New().BeginBrowser(ctx, srv.URL, "https://fort.example/auth/callback")
	if err != nil || l.Nonce == "" || l.Verifier == "" || l.State == "" {
		t.Fatalf("control: %v", err)
	}
	if l.RevocationEndpoint != "" {
		t.Error("tokens would go to a plain http address")
	}
	for _, issuer = range []string{"", "https://other.example"} {
		if _, err := New().BeginBrowser(ctx, srv.URL, "https://fort.example/auth/callback"); err == nil {
			t.Errorf("issuer %q was accepted", issuer)
		}
	}
	if ok, err := New().Offered(ctx, srv.URL); !ok || err != nil {
		t.Errorf("offered: %v, %v", ok, err)
	}
	if ok, err := New().Offered(ctx, srv.URL+"/none"); ok || err != nil {
		t.Errorf("a Pylon without discovery: %v, %v", ok, err)
	}
}
