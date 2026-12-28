// SPDX-License-Identifier: Apache-2.0

package main

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html/template"
	"math/big"
	"net/http"
	"net/url"
	"sync"
	"time"
)

const (
	clientID    = "workfort-demo"
	appRedirect = "workfort://auth/callback"
	tokenLife   = time.Hour
	codeLife    = 2 * time.Minute
)

// signIn is the fort's OIDC provider. It has one account that can sign in, the
// owner. The other people and agents only exist to write the sample data.
type signIn struct {
	issuer   string
	password string
	key      *rsa.PrivateKey

	mu      sync.Mutex
	codes   map[string]grant
	refresh map[string]bool
}

type grant struct {
	challenge, nonce string
	expires          time.Time
}

func newSignIn(issuer, password string, key *rsa.PrivateKey) *signIn {
	return &signIn{issuer: issuer, password: password, key: key, codes: map[string]grant{}, refresh: map[string]bool{}}
}

func randomText() string {
	b := make([]byte, 24)
	rand.Read(b) // never fails (crypto/rand)
	return base64.RawURLEncoding.EncodeToString(b)
}

// token signs an ID token for p, which the services also take as access token.
func (s *signIn) token(p person, nonce string) string {
	now := time.Now()
	claims := map[string]any{
		"iss": s.issuer, "aud": clientID, "sub": p.sub(), "iat": now.Unix(), "exp": now.Add(tokenLife).Unix(),
		"preferred_username": p.username, "name": p.name, "display_name": p.name, "type": p.kind,
		"email": p.username + "@larkspur.example", "email_verified": true, "groups": []string{},
	}
	if nonce != "" {
		claims["nonce"] = nonce
	}
	part := func(v any) string {
		b, _ := json.Marshal(v) // maps of plain values
		return base64.RawURLEncoding.EncodeToString(b)
	}
	signed := part(map[string]string{"alg": "RS256", "typ": "JWT", "kid": "demo"}) + "." + part(claims)
	sum := sha256.Sum256([]byte(signed))
	sig, err := rsa.SignPKCS1v15(rand.Reader, s.key, crypto.SHA256, sum[:])
	if err != nil {
		panic(err) // the key is one we made
	}
	return signed + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func (s *signIn) routes(mux *http.ServeMux) {
	mux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		reply(w, http.StatusOK, map[string]any{
			"issuer": s.issuer, "authorization_endpoint": s.issuer + "/sign-in", "token_endpoint": s.issuer + "/token",
			"jwks_uri": s.issuer + "/jwks.json", "response_types_supported": []string{"code"}, "subject_types_supported": []string{"public"},
			"id_token_signing_alg_values_supported": []string{"RS256"}, "code_challenge_methods_supported": []string{"S256"},
		})
	})
	mux.HandleFunc("GET /jwks.json", func(w http.ResponseWriter, r *http.Request) {
		reply(w, http.StatusOK, map[string]any{"keys": []any{map[string]string{
			"kty": "RSA", "use": "sig", "alg": "RS256", "kid": "demo",
			"n": base64.RawURLEncoding.EncodeToString(s.key.N.Bytes()),
			"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(s.key.E)).Bytes()),
		}}})
	})
	mux.HandleFunc("GET /sign-in", func(w http.ResponseWriter, r *http.Request) {
		if msg := checkAuthorize(r.URL.Query()); msg != "" {
			http.Error(w, msg, http.StatusBadRequest)
			return
		}
		signInPage(w, "")
	})
	mux.HandleFunc("POST /sign-in", s.authorize)
	mux.HandleFunc("POST /token", s.exchange)
}

func checkAuthorize(q url.Values) string {
	switch {
	case q.Get("client_id") != clientID:
		return "unknown client_id"
	case q.Get("redirect_uri") != appRedirect:
		return "redirect_uri must be " + appRedirect
	case q.Get("response_type") != "code", q.Get("code_challenge_method") != "S256", q.Get("code_challenge") == "":
		return "only the code flow with PKCE (S256) is supported"
	}
	return ""
}

func (s *signIn) authorize(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	q := r.URL.Query()
	if msg := checkAuthorize(q); msg != "" {
		http.Error(w, msg, http.StatusBadRequest)
		return
	}
	user, password := r.PostFormValue("username"), r.PostFormValue("password")
	if user != owner.username || subtle.ConstantTimeCompare([]byte(password), []byte(s.password)) != 1 {
		w.WriteHeader(http.StatusUnauthorized)
		signInPage(w, "Wrong username or password.")
		return
	}
	code := randomText()
	s.mu.Lock()
	s.codes[code] = grant{q.Get("code_challenge"), q.Get("nonce"), time.Now().Add(codeLife)}
	s.mu.Unlock()
	http.Redirect(w, r, appRedirect+"?"+url.Values{"code": {code}, "state": {q.Get("state")}}.Encode(), http.StatusSeeOther)
}

func (s *signIn) exchange(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, 16<<10)
	var nonce string
	ok := false
	s.mu.Lock()
	switch r.PostFormValue("grant_type") {
	case "authorization_code":
		code := r.PostFormValue("code")
		g, known := s.codes[code]
		delete(s.codes, code)
		sum := sha256.Sum256([]byte(r.PostFormValue("code_verifier")))
		ok = known && time.Now().Before(g.expires) && r.PostFormValue("client_id") == clientID &&
			r.PostFormValue("redirect_uri") == appRedirect && g.challenge == base64.RawURLEncoding.EncodeToString(sum[:])
		nonce = g.nonce
	case "refresh_token":
		old := r.PostFormValue("refresh_token")
		ok = s.refresh[old]
		delete(s.refresh, old)
	}
	next := randomText()
	if ok {
		s.refresh[next] = true
	}
	s.mu.Unlock()
	if !ok {
		reply(w, http.StatusBadRequest, map[string]string{"error": "invalid_grant"})
		return
	}
	t := s.token(owner, nonce)
	w.Header().Set("Cache-Control", "no-store")
	reply(w, http.StatusOK, map[string]any{"token_type": "Bearer", "expires_in": int(tokenLife.Seconds()),
		"id_token": t, "access_token": t, "refresh_token": next})
}

var page = template.Must(template.New("").Parse(`<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in to {{.Fort}}</title>
<style>body{font:16px system-ui;max-width:20rem;margin:15vh auto;padding:0 1rem;color-scheme:light dark}
label,input,button{display:block;width:100%;box-sizing:border-box}input,button{font:inherit;padding:.6rem;margin:.3rem 0 1rem}</style>
<h1>{{.Fort}}</h1><form method="post">
<label>Username <input name="username" autocomplete="username" autocapitalize="none" required></label>
<label>Password <input name="password" type="password" autocomplete="current-password" required></label>
{{with .Problem}}<p role="alert">{{.}}</p>{{end}}<button>Sign in</button></form></html>`))

func signInPage(w http.ResponseWriter, problem string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	page.Execute(w, map[string]string{"Fort": fortName, "Problem": problem})
}

func reply(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(v); err != nil {
		fmt.Println("answer not sent:", err)
	}
}
