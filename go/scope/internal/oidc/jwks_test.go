// SPDX-License-Identifier: Apache-2.0

package oidc

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"maps"
	"net/http/httptest"
	"testing"
	"time"
)

var b64 = base64.RawURLEncoding.EncodeToString

func compact(header, claims map[string]any, sign func(signed []byte) []byte) string {
	h, _ := json.Marshal(header)
	c, _ := json.Marshal(claims)
	signed := b64(h) + "." + b64(c)
	return signed + "." + b64(sign([]byte(signed)))
}

func digest(h crypto.Hash, b []byte) []byte { d := h.New(); d.Write(b); return d.Sum(nil) }

func rsaJWK(k *rsa.PrivateKey) map[string]any {
	return map[string]any{"kty": "RSA", "kid": "r", "n": b64(k.N.Bytes()), "e": "AQAB"}
}

func with(m map[string]any, key string, v any) map[string]any {
	m = maps.Clone(m)
	m[key] = v
	return m
}

func parse(t *testing.T, set ...map[string]any) (out []jwk) {
	t.Helper()
	b, _ := json.Marshal(set)
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestSignature(t *testing.T) {
	claims := map[string]any{"sub": "alice"}
	rk, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	rs := func(h crypto.Hash) func([]byte) []byte {
		return func(b []byte) []byte { s, _ := rsa.SignPKCS1v15(rand.Reader, rk, h, digest(h, b)); return s }
	}
	ps := func(b []byte) []byte {
		s, _ := rsa.SignPSS(rand.Reader, rk, crypto.SHA256, digest(crypto.SHA256, b), &rsa.PSSOptions{SaltLength: rsa.PSSSaltLengthEqualsHash})
		return s
	}
	public := rsaJWK(rk)
	good := compact(map[string]any{"alg": "RS256", "kid": "r"}, claims, rs(crypto.SHA256))
	type try struct {
		token string
		key   map[string]any
		ok    bool
	}
	tries := map[string]try{
		"RS256":               {good, public, true},
		"RS512":               {compact(map[string]any{"alg": "RS512", "kid": "r"}, claims, rs(crypto.SHA512)), public, true},
		"PS256":               {compact(map[string]any{"alg": "PS256"}, claims, ps), public, true},
		"no key ID":           {compact(map[string]any{"alg": "RS256"}, claims, rs(crypto.SHA256)), public, true},
		"another key ID":      {good, with(public, "kid", "other"), false},
		"an encryption key":   {good, with(public, "use", "enc"), false},
		"a key for PS256":     {good, with(public, "alg", "PS256"), false},
		"changed claims":      {good[:len(good)-8] + "AAAAAAAA", public, false},
		"an unknown critical": {compact(map[string]any{"alg": "RS256", "crit": []string{"x"}}, claims, rs(crypto.SHA256)), public, false},
		"none":                {compact(map[string]any{"alg": "none"}, claims, func([]byte) []byte { return nil }), public, false},
		"the key as a secret": {compact(map[string]any{"alg": "HS256", "kid": "r"}, claims, func(b []byte) []byte {
			m := hmac.New(crypto.SHA256.New, rk.N.Bytes())
			m.Write(b)
			return m.Sum(nil)
		}), public, false},
		"not a token": {"a.b", public, false},
	}
	for name, x := range map[string]struct {
		curve elliptic.Curve
		hash  crypto.Hash
		size  int
	}{"ES256": {elliptic.P256(), crypto.SHA256, 32}, "ES384": {elliptic.P384(), crypto.SHA384, 48}, "ES512": {elliptic.P521(), crypto.SHA512, 66}} {
		k, err := ecdsa.GenerateKey(x.curve, rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		point, _ := k.PublicKey.Bytes()
		public := map[string]any{"kty": "EC", "crv": x.curve.Params().Name, "x": b64(point[1 : 1+x.size]), "y": b64(point[1+x.size:])}
		token := compact(map[string]any{"alg": name}, claims, func(b []byte) []byte {
			r, s, _ := ecdsa.Sign(rand.Reader, k, digest(x.hash, b))
			return append(r.FillBytes(make([]byte, x.size)), s.FillBytes(make([]byte, x.size))...)
		})
		tries[name] = try{token, public, true}
		tries[name+" off the curve"] = try{token, with(public, "y", b64(make([]byte, x.size))), false}
		tries[name+" short"] = try{token, with(public, "x", ""), false}
	}
	ed, private, _ := ed25519.GenerateKey(rand.Reader)
	edToken := compact(map[string]any{"alg": "EdDSA"}, claims, func(b []byte) []byte { return ed25519.Sign(private, b) })
	edKey := map[string]any{"kty": "OKP", "crv": "Ed25519", "x": b64(ed)}
	tries["EdDSA"] = try{edToken, edKey, true}
	tries["EdDSA short"] = try{edToken, with(edKey, "x", "AA"), false}
	for name, x := range tries {
		if err := checkSignature(x.token, parse(t, x.key)); (err == nil) != x.ok {
			t.Errorf("%s: %v", name, err)
		}
	}
	if checkSignature(good, nil) == nil {
		t.Error("accepted without a key")
	}
}

// TestPlainHTTPProvider: the web server takes tokens from a provider on http only with
// the provider's signature, and spends no code or refresh token when it can't check it.
func TestPlainHTTPProvider(t *testing.T) {
	ctx := context.Background()
	p, c := startProvider(t, httptest.NewServer)
	mine, _ := rsa.GenerateKey(rand.Reader, 2048)
	other, _ := rsa.GenerateKey(rand.Reader, 2048)
	signer := mine
	p.idToken = func() string {
		return compact(map[string]any{"alg": "RS256", "kid": "r"}, map[string]any{"iss": p.URL, "aud": "c", "sub": "alice", "exp": time.Now().Add(time.Hour).Unix()},
			func(b []byte) []byte {
				s, _ := rsa.SignPKCS1v15(rand.Reader, signer, crypto.SHA256, digest(crypto.SHA256, b))
				return s
			})
	}
	keys := func() any { return []any{"not a key", rsaJWK(mine)} }
	p.keys = keys

	p.jwks = "ftp://127.0.0.1/k"
	if _, err := c.BeginBrowser(ctx, p.URL, callback); err == nil {
		t.Error("a provider without usable keys was accepted")
	}
	p.jwks, p.issuer = "", p.URL+"/"
	if _, err := c.BeginBrowser(ctx, p.URL, callback); err == nil {
		t.Error("another issuer was accepted")
	}
	p.issuer = ""
	l, err := c.BeginBrowser(ctx, p.URL, callback)
	if err != nil || l.JWKSURI != p.URL+"/k" || l.RevocationEndpoint != p.URL+"/r" {
		t.Fatalf("control: %+v, %v", l, err)
	}

	exchange := func() error { _, err := c.Exchange(ctx, l, "code", ""); return err }
	refresh := func() (bool, error) { _, refused, err := c.RefreshBrowser(ctx, l, "refresh"); return refused, err }
	tokens, err := c.Exchange(ctx, l, "code", "")
	if err != nil {
		t.Fatal(err)
	}
	if sub, err := c.Subject(l, tokens.IDToken, false); err != nil || sub != "alice" {
		t.Errorf("subject: %q, %v", sub, err)
	}
	if refused, err := refresh(); err != nil || refused {
		t.Errorf("refresh: %v, %v", refused, err)
	}

	signer = other
	if exchange() == nil {
		t.Error("a forged token was accepted")
	}
	if refused, err := refresh(); err == nil || !refused {
		t.Errorf("a forged token after a refresh: %v, %v", refused, err)
	}

	// New keys between the first look and the token.
	asked := 0
	p.keys = func() any {
		if asked++; asked == 1 {
			return keys()
		}
		return []any{rsaJWK(other)}
	}
	if err := exchange(); err != nil {
		t.Errorf("changed keys: %v", err)
	}

	p.keys = nil
	before := p.posts.Load()
	if exchange() == nil {
		t.Error("accepted without keys")
	}
	if refused, err := refresh(); err == nil || refused {
		t.Errorf("a refresh without keys: %v, %v", refused, err)
	}
	if n := p.posts.Load(); n != before {
		t.Errorf("%d secrets were spent without keys", n-before)
	}
}
