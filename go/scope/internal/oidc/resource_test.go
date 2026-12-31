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
	"testing"
)

// The provider gives a token for one API only if the request names that API, and leaves
// out openid. Nothing of the user's sign-in is part of it.
func TestResourceToken(t *testing.T) {
	const audience = "https://renewal.test.invalid"
	var authorized, exchanged url.Values
	answer := `{"access_token":"for-the-api","token_type":"Bearer"}`
	mux := http.NewServeMux()
	provider := httptest.NewServer(mux)
	defer provider.Close()
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintf(w, `{"issuer":%q,"authorization_endpoint":%q,"token_endpoint":%q}`, provider.URL, provider.URL+"/authorize", provider.URL+"/token")
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		r.ParseForm()
		exchanged = r.PostForm
		if r.Header.Get("Authorization") != "" {
			t.Error("a token was sent")
		}
		fmt.Fprint(w, answer)
	})
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	redirect := "http://" + l.Addr().String() + "/callback"
	l.Close()

	browse := func(page string) error {
		u, err := url.Parse(page)
		if err != nil {
			return err
		}
		authorized = u.Query()
		visit := func(query string) int {
			resp, err := http.Get(redirect + query)
			if err != nil {
				t.Error(err)
				return 0
			}
			resp.Body.Close()
			return resp.StatusCode
		}
		if visit("?code=stolen&state=other") != http.StatusNotFound {
			t.Error("an answer with another state was taken")
		}
		if visit("?code=c1&state="+url.QueryEscape(authorized.Get("state"))) != http.StatusOK {
			t.Error("the answer was refused")
		}
		return nil
	}
	r := Resource{IssuerURL: provider.URL, ClientID: "client", RedirectURI: redirect, Audience: audience, Scopes: []string{"certificates:renew"}}
	token, err := New().ResourceToken(t.Context(), r, browse)
	if err != nil || token != "for-the-api" {
		t.Fatalf("%q, %v", token, err)
	}
	if authorized.Get("scope") != "certificates:renew" || authorized.Get("resource") != audience || authorized.Has("nonce") || authorized.Get("code_challenge_method") != "S256" {
		t.Errorf("asked for %v", authorized)
	}
	sum := sha256.Sum256([]byte(exchanged.Get("code_verifier")))
	if exchanged.Get("resource") != audience || exchanged.Get("code") != "c1" || authorized.Get("code_challenge") != base64.RawURLEncoding.EncodeToString(sum[:]) {
		t.Errorf("exchanged %v", exchanged)
	}

	// An ID token is no replacement.
	answer = `{"id_token":"of-the-user"}`
	if token, err := New().ResourceToken(t.Context(), r, browse); err == nil {
		t.Errorf("got %q", token)
	}
	never := func(string) error { t.Error("the browser opened"); return nil }
	for _, scopes := range [][]string{nil, {"openid"}, {"certificates:renew", "openid"}, {"offline_access"}} {
		bad := r
		bad.Scopes = scopes
		if _, err := New().ResourceToken(t.Context(), bad, never); err == nil {
			t.Errorf("scopes %q were accepted", scopes)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	if _, err := New().ResourceToken(ctx, r, func(string) error { cancel(); return nil }); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled: %v", err)
	}
}
