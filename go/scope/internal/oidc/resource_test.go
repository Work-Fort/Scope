// SPDX-License-Identifier: Apache-2.0

package oidc

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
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

// A redirect without a port gets a free one, and the provider hears the same one twice.
func TestResourceTokenOnAnyLoopbackPort(t *testing.T) {
	var exchanged string
	mux := http.NewServeMux()
	provider := httptest.NewServer(mux)
	defer provider.Close()
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintf(w, `{"issuer":%q,"authorization_endpoint":%q,"token_endpoint":%q}`, provider.URL, provider.URL+"/authorize", provider.URL+"/token")
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, r *http.Request) {
		exchanged = r.PostFormValue("redirect_uri")
		fmt.Fprint(w, `{"access_token":"for-the-api","token_type":"Bearer"}`)
	})
	r := Resource{IssuerURL: provider.URL, ClientID: "client", Audience: "https://renewal.test.invalid", Scopes: []string{"certificates:renew"}}
	for _, host := range []string{"127.0.0.1", "localhost"} {
		r.RedirectURI = "http://" + host + "/callback"
		asked := ""
		token, err := New().ResourceToken(t.Context(), r, func(page string) error {
			u, err := url.Parse(page)
			if err != nil {
				return err
			}
			asked = u.Query().Get("redirect_uri")
			back, err := url.Parse(asked)
			if err != nil || back.Hostname() != host || back.Port() == "" || back.Path != "/callback" {
				t.Errorf("redirect to %q", asked)
			}
			// localhost may also be ::1, where nobody listens.
			visit, err := http.NewRequest(http.MethodGet, "http://127.0.0.1:"+back.Port()+"/callback?code=c1&state="+url.QueryEscape(u.Query().Get("state")), nil)
			if err != nil {
				return err
			}
			visit.Host = back.Host
			resp, err := http.DefaultClient.Do(visit)
			if err != nil {
				return err
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				return errors.New("the answer was refused") // else it waits for another one
			}
			for name, want := range map[string]string{
				"Content-Type":            "text/html; charset=utf-8",
				"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
				"Cache-Control":           "no-store",
				"Referrer-Policy":         "no-referrer",
			} {
				if got := resp.Header.Get(name); got != want {
					t.Errorf("%s: %q", name, got)
				}
			}
			text, err := io.ReadAll(resp.Body)
			if err != nil {
				return err
			}
			for _, want := range []string{"<h1>Sign-in complete</h1>", "You can close this tab and return to WorkFort.", "prefers-color-scheme: dark"} {
				if !strings.Contains(string(text), want) {
					t.Errorf("the page has no %q", want)
				}
			}
			if strings.Contains(strings.ToLower(string(text)), "renew") {
				t.Error("the page speaks of the renewal, which hasn't begun")
			}
			return nil
		})
		if err != nil || token != "for-the-api" || exchanged != asked {
			t.Errorf("%s: %q, %v, exchanged for %q", host, token, err, exchanged)
		}
	}
	for _, elsewhere := range []string{"http://evil.invalid/callback", "http://127.0.0.1.evil.invalid/callback", "http://localhost@evil.invalid/", "https://127.0.0.1/callback", "http://0.0.0.0/callback"} {
		r.RedirectURI = elsewhere
		if _, err := New().ResourceToken(t.Context(), r, func(string) error { t.Error("the browser opened"); return nil }); err == nil {
			t.Errorf("%s was accepted", elsewhere)
		}
	}
}

func TestCallbackPageOfARefusedSignIn(t *testing.T) {
	actual, answer, stop, err := awaitCallback("http://127.0.0.1/callback", "s1")
	if err != nil {
		t.Fatal(err)
	}
	defer stop()
	resp, err := http.Get(actual + "?error=access_denied&state=s1")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	text, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(text), "complete") || !strings.Contains(string(text), "Close this tab and try again in WorkFort.") {
		t.Errorf("the page is %s", text)
	}
	if _, err := ParseCallback(<-answer, "s1"); err == nil {
		t.Error("the refusal didn't arrive")
	}
}
