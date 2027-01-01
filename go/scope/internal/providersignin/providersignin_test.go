// SPDX-License-Identifier: Apache-2.0

package providersignin

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"maps"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"filippo.io/age"
)

const (
	access  = "SECRET-access-token"
	refresh = "SECRET-refresh-token"
	code    = "SECRET-code"
	issued  = "oaiapp_issued"
	subject = "user-sub-1"
)

type m = map[string]any

// signKey signs ID tokens; making one takes a moment.
var signKey, _ = rsa.GenerateKey(rand.Reader, 2048)

func raw(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func jwt(key *rsa.PrivateKey, alg string, claims m) string {
	head, _ := json.Marshal(m{"alg": alg, "kid": "k1"})
	body, _ := json.Marshal(claims)
	text := raw(head) + "." + raw(body)
	sum := sha256.Sum256([]byte(text))
	sig, _ := rsa.SignPKCS1v15(nil, key, crypto.SHA256, sum[:])
	return text + "." + raw(sig)
}

// world is a Hive, an OpenAI and a browser for one sign-in. Tests change its answers.
type world struct {
	t        *testing.T
	s        *Service
	key      *age.X25519Identity
	request  m
	status   int // of the open request
	accepted int // of the delivery
	callback url.Values
	claims   m
	answer   m // the token endpoint's
	signer   *rsa.PrivateKey
	alg      string
	fort     string

	exchanging func()
	exchanged  int
	sealed     m
	opened     url.Values
	page       chan string
	cameBack   bool
	browse     func(redirect string)
	logs       bytes.Buffer
}

func newWorld(t *testing.T) *world {
	key, err := age.GenerateX25519Identity()
	if err != nil {
		t.Fatal(err)
	}
	w := &world{t: t, exchanging: func() {}, key: key, status: 200, accepted: 202, signer: signKey, alg: "RS256", page: make(chan string, 1),
		callback: url.Values{"code": {code}, "client_id": {issued}},
		claims:   m{"sub": subject, "aud": issued, "exp": time.Now().Add(time.Hour).Unix()},
		answer: m{"access_token": access, "refresh_token": refresh, "expires_in": 3600, "earliest_refresh_at": 1900000000,
			"scope": scopes},
		request: m{"version": 1, "request_id": "r1", "account_id": "my account", "public_key": key.Recipient().String(),
			"host_id": "urn:uuid:0b5a", "expires_at": time.Now().Add(time.Hour).UTC().Format(time.RFC3339)}}
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&w.logs, nil)))
	t.Cleanup(func() { slog.SetDefault(old) })

	mux := http.NewServeMux()
	ai := httptest.NewServer(mux)
	t.Cleanup(ai.Close)
	mux.HandleFunc("POST /api/accounts/oauth/token", func(rw http.ResponseWriter, r *http.Request) {
		w.exchanged++
		w.exchanging()
		sum := sha256.Sum256([]byte(r.FormValue("code_verifier")))
		if r.FormValue("code") != code || raw(sum[:]) != w.opened.Get("code_challenge") || r.FormValue("redirect_uri") != w.opened.Get("redirect_uri") {
			t.Errorf("exchange %v", r.Form)
		}
		if w.answer["error"] != nil {
			rw.WriteHeader(400)
		} else {
			claims := m{"iss": ai.URL, "nonce": w.opened.Get("nonce")}
			maps.Copy(claims, w.claims)
			w.answer["id_token"] = jwt(w.signer, w.alg, claims)
		}
		json.NewEncoder(rw).Encode(w.answer)
	})
	mux.HandleFunc("GET /.well-known/jwks.json", func(rw http.ResponseWriter, r *http.Request) {
		json.NewEncoder(rw).Encode(m{"keys": []m{{"kid": "ec", "kty": "EC"},
			{"kid": "k1", "kty": "RSA", "n": raw(signKey.N.Bytes()), "e": raw(big.NewInt(int64(signKey.E)).Bytes())}}})
	})
	w.browse = func(redirect string) {
		resp, err := http.Get(redirect)
		if err != nil {
			t.Error(err)
			return
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		w.page <- string(b)
	}
	w.s = New(Options{Hive: w.hive, CameBack: func() { w.cameBack = true }, Browse: func(u string) error {
		p, err := url.Parse(u)
		if err != nil || p.Path != "/api/accounts/authorize" {
			t.Errorf("opened %s", u)
		}
		w.opened = p.Query()
		q := maps.Clone(w.callback)
		if q.Get("state") == "" {
			q.Set("state", w.opened.Get("state"))
		}
		go w.browse(w.opened.Get("redirect_uri") + "?" + q.Encode())
		return nil
	}})
	w.s.ai.issuer = ai.URL
	return w
}

func (w *world) hive(_ context.Context, fort, method, path string, body []byte) (int, []byte, error) {
	w.fort = fort
	switch method + " " + path {
	case "GET /v1/catalog/accounts/my%20account/sign-in":
		b, _ := json.Marshal(m{"state": "waiting_for_sign_in", "request": w.request})
		return w.status, b, nil
	case "POST /v1/catalog/accounts/my%20account/sign-in/sealed":
		var sent struct {
			RequestID string `json:"request_id"`
			Sealed    string
		}
		json.Unmarshal(body, &sent)
		b, err := base64.StdEncoding.DecodeString(sent.Sealed)
		if err != nil || sent.RequestID != "r1" {
			w.t.Errorf("delivered %s: %v", body, err)
		}
		plain, err := age.Decrypt(bytes.NewReader(b), w.key)
		if err != nil {
			w.t.Fatal(err)
		}
		if err := json.NewDecoder(plain).Decode(&w.sealed); err != nil {
			w.t.Error(err)
		}
		return w.accepted, nil, nil
	}
	w.t.Errorf("asked Hive %s %s", method, path)
	return 500, nil, nil
}

func (w *world) run() Result {
	w.t.Helper()
	r, err := w.s.Invoke(w.t.Context(), "start_provider_sign_in", json.RawMessage(`{"fort":"my%20fort","provider":"openai-chatgpt","account":"my account"}`))
	if err != nil {
		w.t.Fatal(err)
	}
	b, _ := json.Marshal(r)
	for _, text := range []string{string(b), w.logs.String()} {
		if strings.Contains(text, "SECRET") {
			w.t.Errorf("a secret is in %s", text)
		}
	}
	return r.(Result)
}

func (w *world) fails(part string) {
	w.t.Helper()
	if r := w.run(); r.Status != "failed" || !strings.Contains(r.Reason, part) {
		w.t.Errorf("%+v, want %q", r, part)
	}
	if w.sealed != nil && w.accepted == 202 {
		w.t.Error("delivered")
	}
}

func TestFirstSignIn(t *testing.T) {
	w := newWorld(t)
	if r := w.run(); r.Status != "delivered" || r.Reason != "" {
		t.Fatalf("%+v\n%s", r, &w.logs)
	}
	if p := <-w.page; !strings.Contains(p, "signed in to ChatGPT") || strings.Contains(p, "SECRET") {
		t.Errorf("page %s", p)
	}
	if !w.cameBack || w.fort != "my fort" || w.opened.Get("client_id") != dynamicClient || w.opened.Get("agent_name_hint") != "WorkFort" {
		t.Errorf("fort %q, opened %v", w.fort, w.opened)
	}
	for k, want := range (m{"version": 1.0, "request_id": "r1", "account_id": "my account", "host_id": "urn:uuid:0b5a", "client_id": issued,
		"access_token": access, "refresh_token": refresh, "scope": scopes, "earliest_refresh_at": "2030-03-17T17:46:40Z"}) {
		if w.sealed[k] != want {
			t.Errorf("%s = %v, want %v", k, w.sealed[k], want)
		}
	}
	at, err := time.Parse(time.RFC3339, w.sealed["expires_at"].(string))
	if d := time.Until(at); err != nil || d < 59*time.Minute || d > time.Hour {
		t.Errorf("expires at %v", w.sealed["expires_at"])
	}
}

func TestSignInAgain(t *testing.T) {
	w := newWorld(t)
	w.request["client_id"], w.request["subject"] = issued, subject
	w.callback.Del("client_id")
	w.claims["aud"] = []string{"x", issued}
	if r := w.run(); r.Status != "delivered" || w.opened.Get("client_id") != issued || w.opened.Has("agent_name_hint") {
		t.Errorf("%+v, opened %v", r, w.opened)
	}
}

func TestRefusals(t *testing.T) {
	other, _ := rsa.GenerateKey(rand.Reader, 2048)
	for name, c := range map[string]struct {
		change func(w *world)
		part   string
		// opened: the browser was; exchanged: the code was used.
		opened, exchanged bool
	}{
		"signed out":          {func(w *world) { w.status = 401 }, "sign-in has ended", false, false},
		"no permission":       {func(w *world) { w.status = 403 }, "permission", false, false},
		"no account":          {func(w *world) { w.status = 404 }, "“my account”", false, false},
		"no Hive":             {func(w *world) { w.status = 502 }, "can't reach Teams", false, false},
		"no request":          {func(w *world) { w.request = nil }, "Nothing is waiting", false, false},
		"newer version":       {func(w *world) { w.request["version"] = 2 }, "newer WorkFort", false, false},
		"no version":          {func(w *world) { delete(w.request, "version") }, "incomplete", false, false},
		"another account":     {func(w *world) { w.request["account_id"] = "b" }, "incomplete", false, false},
		"bad key":             {func(w *world) { w.request["public_key"] = "age1x" }, "incomplete", false, false},
		"half known":          {func(w *world) { w.request["client_id"] = issued }, "incomplete", false, false},
		"expired":             {func(w *world) { w.request["expires_at"] = "2020-01-01T00:00:00Z" }, "expired", false, false},
		"declined":            {func(w *world) { w.callback = url.Values{"error": {"access_denied"}} }, "declined", true, false},
		"odd error":           {func(w *world) { w.callback = url.Values{"error": {"<b>SECRET"}} }, "refused the sign-in.", true, false},
		"another sender":      {func(w *world) { w.callback.Set("iss", "https://evil.example") }, "verify", true, false},
		"not registered":      {func(w *world) { w.callback.Set("client_id", dynamicClient) }, "registering", true, false},
		"no code":             {func(w *world) { w.callback.Del("code") }, "expected", true, false},
		"another client":      {func(w *world) { w.request["client_id"], w.request["subject"] = "x", subject }, "different registration", true, false},
		"code refused":        {func(w *world) { w.answer = m{"error": "invalid_grant"} }, "(invalid_grant)", true, true},
		"another key":         {func(w *world) { w.signer = other }, "verify", true, true},
		"another algorithm":   {func(w *world) { w.alg = "none" }, "verify", true, true},
		"another issuer":      {func(w *world) { w.claims["iss"] = "https://evil.example" }, "verify", true, true},
		"another audience":    {func(w *world) { w.claims["aud"] = "x" }, "verify", true, true},
		"another nonce":       {func(w *world) { w.claims["nonce"] = "x" }, "verify", true, true},
		"old token":           {func(w *world) { w.claims["exp"] = time.Now().Add(-time.Hour).Unix() }, "verify", true, true},
		"no expiry":           {func(w *world) { delete(w.claims, "exp") }, "verify", true, true},
		"another subject":     {func(w *world) { w.request["client_id"], w.request["subject"] = issued, "x" }, "different ChatGPT account", true, true},
		"no plan":             {func(w *world) { w.answer["scope"] = "openid" }, "plan", true, true},
		"no refresh token":    {func(w *world) { w.answer["refresh_token"] = "" }, "expected", true, true},
		"delivery refused":    {func(w *world) { w.accepted = 409 }, "no longer accepts", true, true},
		"huge answer":         {func(w *world) { w.answer["x"] = strings.Repeat("x", maxAnswer) }, "expected", true, true},
		"browser didn't open": {func(w *world) { w.s.o.Browse = func(string) error { return io.EOF } }, "open your browser", false, false},
		"too slow":            {func(w *world) { w.s.limit = time.Millisecond; w.browse = func(string) {} }, "in time", true, false},
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld(t)
			c.change(w)
			w.fails(c.part)
			if (w.opened != nil) != c.opened || (w.exchanged > 0) != c.exchanged {
				t.Errorf("opened %v, exchanged %d", w.opened != nil, w.exchanged)
			}
		})
	}
}

func TestNamesThatChangeThePath(t *testing.T) {
	s := New(Options{})
	for _, fort := range []string{"", ".", "..", "%2e%2E", "a/b", "a%2fb", "a?b", "a#b", `a\b`, "%zz"} {
		if _, err := s.hive(fort, "a"); err == nil {
			t.Errorf("took the fort %q", fort)
		}
	}
	for _, account := range []string{"", ".", ".."} {
		if _, err := s.hive("a", account); err == nil {
			t.Errorf("took the account %q", account)
		}
	}
	if h, err := s.hive("a", "a/../b?c"); err != nil || h.path != "/v1/catalog/accounts/a%2F..%2Fb%3Fc/sign-in" {
		t.Errorf("%q, %v", h.path, err)
	}
}

func TestExpiresDuringTheExchange(t *testing.T) {
	w := newWorld(t)
	var ahead atomic.Int64
	w.s.now = func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) }
	w.claims["exp"] = time.Now().Add(3 * time.Hour).Unix()
	w.exchanging = func() { ahead.Store(int64(2 * time.Hour)) }
	w.fails("expired")
}

func TestWrongStateDoesNotEndTheWait(t *testing.T) {
	w := newWorld(t)
	come := w.browse
	w.browse = func(redirect string) {
		u, _ := url.Parse(redirect)
		q := u.Query()
		q.Set("state", "x")
		for _, c := range []struct {
			url  string
			want int
		}{{"http://" + u.Host + u.Path + "?" + q.Encode(), 400}, {"http://" + u.Host + "/favicon.ico", 404}} {
			resp, err := http.Get(c.url)
			if err != nil {
				t.Error(err)
				continue
			}
			resp.Body.Close()
			if resp.StatusCode != c.want {
				t.Errorf("%s: %d", c.url, resp.StatusCode)
			}
		}
		come(redirect)
	}
	if r := w.run(); r.Status != "delivered" {
		t.Errorf("%+v", r)
	}
}

func TestCancel(t *testing.T) {
	for _, how := range []string{"cancel", "a newer sign-in"} {
		w := newWorld(t)
		redirect := make(chan string, 1)
		w.browse = func(string) {
			redirect <- w.opened.Get("redirect_uri")
			if how == "cancel" {
				w.s.Invoke(t.Context(), "cancel_provider_sign_in", nil)
			} else {
				w.s.replace(func() {})
			}
		}
		if r := w.run(); r.Status != "cancelled" || w.exchanged != 0 || w.sealed != nil {
			t.Errorf("%s: %+v", how, r)
		}
		if _, err := http.Get(<-redirect); err == nil {
			t.Errorf("%s: the port is still open", how)
		}
	}
}
