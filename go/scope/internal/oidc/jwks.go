// SPDX-License-Identifier: Apache-2.0

package oidc

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rsa"
	_ "crypto/sha256" // for crypto.Hash
	_ "crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"strings"
)

// The signature of an ID token (OpenID Connect Core 3.1.3.7, steps 6 to 8), for issuers
// on plain http: there no TLS tells whose answer it is. The keys come the same way, so
// this doesn't stop someone who can change the traffic, which is what the user is
// warned of. It does stop a token that isn't the provider's own.

var errSignature = errors.New("the ID token's signature is not the provider's")

// jwk is one public key of a provider.
type jwk struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	Use string `json:"use"`
	Alg string `json:"alg"`
	Crv string `json:"crv"`
	N   string `json:"n"`
	E   string `json:"e"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

// algorithm is a JWS algorithm. There is none for "none" and for the ones with a shared
// secret: a public client has no secret.
type algorithm struct {
	kty, crv string
	hash     crypto.Hash
	pss      bool
}

var algorithms = map[string]algorithm{
	"RS256": {kty: "RSA", hash: crypto.SHA256},
	"RS384": {kty: "RSA", hash: crypto.SHA384},
	"RS512": {kty: "RSA", hash: crypto.SHA512},
	"PS256": {kty: "RSA", hash: crypto.SHA256, pss: true},
	"PS384": {kty: "RSA", hash: crypto.SHA384, pss: true},
	"PS512": {kty: "RSA", hash: crypto.SHA512, pss: true},
	"ES256": {kty: "EC", crv: "P-256", hash: crypto.SHA256},
	"ES384": {kty: "EC", crv: "P-384", hash: crypto.SHA384},
	"ES512": {kty: "EC", crv: "P-521", hash: crypto.SHA512},
	"EdDSA": {kty: "OKP", crv: "Ed25519"},
}

const minRSABits = 2048

// keys reads a provider's key set.
func (c *Client) keys(ctx context.Context, uri string) ([]jwk, error) {
	_, body, err := c.call(ctx, http.MethodGet, uri, "", nil)
	if err != nil {
		return nil, fmt.Errorf("OIDC keys: %w", err)
	}
	var set struct {
		// Raw: one key of an unknown form must not spoil the others.
		Keys []json.RawMessage `json:"keys"`
	}
	if json.Unmarshal(body, &set) != nil {
		return nil, errors.New("invalid OIDC key set JSON")
	}
	var out []jwk
	for _, raw := range set.Keys {
		var k jwk
		if json.Unmarshal(raw, &k) == nil {
			out = append(out, k)
		}
	}
	if len(out) == 0 {
		return nil, errors.New("the provider has no keys")
	}
	return out, nil
}

// signedTokens calls ask for tokens and checks the signature of the ID token that comes,
// if one does. It reads the keys first: a code or refresh token counts only once, so
// it isn't spent while nobody could check the answer.
func (c *Client) signedTokens(ctx context.Context, jwksURI string, ask func() (idToken string, err error)) error {
	keys, err := c.keys(ctx, jwksURI)
	if err != nil {
		return err
	}
	token, err := ask()
	if err != nil || token == "" {
		return err
	}
	if checkSignature(token, keys) == nil {
		return nil
	}
	// The provider may have changed its keys in between.
	if keys, err = c.keys(ctx, jwksURI); err != nil {
		return errSignature
	}
	return checkSignature(token, keys)
}

func checkSignature(token string, keys []jwk) error {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return errSignature
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return errSignature
	}
	var h struct {
		Alg  string          `json:"alg"`
		Kid  string          `json:"kid"`
		Crit json.RawMessage `json:"crit"`
	}
	// crit names extensions that must be understood: none is.
	if json.Unmarshal(raw, &h) != nil || h.Crit != nil {
		return errSignature
	}
	alg, known := algorithms[h.Alg]
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if !known || err != nil {
		return errSignature
	}
	signed := []byte(parts[0] + "." + parts[1])
	for _, k := range keys {
		if k.Kty != alg.kty || alg.crv != "" && k.Crv != alg.crv || h.Kid != "" && k.Kid != h.Kid ||
			k.Use != "" && k.Use != "sig" || k.Alg != "" && k.Alg != h.Alg {
			continue
		}
		if k.verify(alg, signed, sig) {
			return nil
		}
	}
	return errSignature
}

func (k jwk) verify(alg algorithm, signed, sig []byte) bool {
	var digest []byte
	if alg.hash != 0 {
		h := alg.hash.New()
		h.Write(signed)
		digest = h.Sum(nil)
	}
	switch alg.kty {
	case "RSA":
		n, e := number(k.N), number(k.E)
		if n == nil || e == nil || n.BitLen() < minRSABits || !e.IsInt64() || e.Int64() < 3 || e.Int64() >= 1<<31 {
			return false
		}
		key := &rsa.PublicKey{N: n, E: int(e.Int64())}
		if alg.pss {
			return rsa.VerifyPSS(key, alg.hash, digest, sig, &rsa.PSSOptions{SaltLength: rsa.PSSSaltLengthEqualsHash}) == nil
		}
		return rsa.VerifyPKCS1v15(key, alg.hash, digest, sig) == nil
	case "EC":
		curve := map[string]elliptic.Curve{"P-256": elliptic.P256(), "P-384": elliptic.P384(), "P-521": elliptic.P521()}[alg.crv]
		size := (curve.Params().BitSize + 7) / 8
		x, errX := base64.RawURLEncoding.DecodeString(k.X)
		y, errY := base64.RawURLEncoding.DecodeString(k.Y)
		if errX != nil || errY != nil || len(x) != size || len(y) != size || len(sig) != 2*size {
			return false
		}
		key, err := ecdsa.ParseUncompressedPublicKey(curve, append(append([]byte{4}, x...), y...)) // checks that it is on the curve
		return err == nil && ecdsa.Verify(key, digest, new(big.Int).SetBytes(sig[:size]), new(big.Int).SetBytes(sig[size:]))
	case "OKP":
		x, err := base64.RawURLEncoding.DecodeString(k.X)
		return err == nil && len(x) == ed25519.PublicKeySize && ed25519.Verify(x, signed, sig)
	}
	return false
}

func number(s string) *big.Int {
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || len(b) == 0 {
		return nil
	}
	return new(big.Int).SetBytes(b)
}
