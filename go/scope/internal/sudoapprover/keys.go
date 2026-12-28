// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"errors"
	"fmt"
	"sync"
)

// Signing keys of approvers' devices: how they are written, how a signature is checked, and
// the keys this service holds for the admins of a desktop.
//
// There is one algorithm, ECDSA on P-256 with SHA-256 and signatures in ASN.1 DER. Public
// keys are SubjectPublicKeyInfo (SPKI) in DER, and a key's ID is the lowercase hex SHA-256
// of those bytes.
const algorithm = "ecdsa-p256-sha256"

// spkiPrefix comes before the uncompressed point in the SPKI of every P-256 key:
// id-ecPublicKey with the named curve prime256v1.
var spkiPrefix = []byte{
	0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a,
	0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
}

// parseKey reads the SPKI of a P-256 key. Exactly one form is accepted, so that a key has
// one ID.
func parseKey(public []byte) (*ecdsa.PublicKey, error) {
	const bad = "not a P-256 public key (SubjectPublicKeyInfo in DER)"
	point, ok := bytes.CutPrefix(public, spkiPrefix)
	if !ok || len(point) != 65 || point[0] != 4 {
		return nil, errors.New(bad)
	}
	key, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), point)
	if err != nil {
		return nil, errors.New(bad)
	}
	return key, nil
}

// KeyID names a public key.
func KeyID(public []byte) string { return sha(public) }

// verify: signature over exactly message is by the key.
func verify(alg string, public, message, signature []byte) bool {
	key, err := parseKey(public)
	sum := sha256.Sum256(message)
	return err == nil && alg == algorithm && ecdsa.VerifyASN1(key, sum[:], signature)
}

// signingKey is a private key that signs for one admin of this desktop.
type signingKey struct {
	private *ecdsa.PrivateKey
	public  []byte
	id      string
}

// generateKey makes a new key as PKCS#8.
func generateKey() ([]byte, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	return x509.MarshalPKCS8PrivateKey(key)
}

func signingKeyFrom(pkcs8 []byte) (*signingKey, error) {
	parsed, err := x509.ParsePKCS8PrivateKey(pkcs8)
	if err != nil {
		return nil, fmt.Errorf("the key can't be read: %w", err)
	}
	key, ok := parsed.(*ecdsa.PrivateKey)
	if !ok || key.Curve != elliptic.P256() {
		return nil, errors.New("the key can't be read: it is not a P-256 key")
	}
	public, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		return nil, err
	}
	if _, err := parseKey(public); err != nil {
		return nil, err
	}
	return &signingKey{key, public, KeyID(public)}, nil
}

func (k *signingKey) sign(message []byte) ([]byte, error) {
	sum := sha256.Sum256(message)
	return ecdsa.SignASN1(rand.Reader, k.private, sum[:])
}

// storedKey is <state_dir>/device-keys/<uid>.json, readable by root only.
type storedKey struct {
	UID uint32 `json:"uid"`
	// User: a user ID can pass to another account later, which must not get the key.
	User       string `json:"user"`
	Algorithm  string `json:"algorithm"`
	PrivateKey []byte `json:"private_key"` // PKCS#8
}

// keyStore has the keys of this desktop's admins, one for each.
type keyStore struct {
	dir     string
	trusted uint32
	making  sync.Mutex // Two connections of one admin must not make two keys.
}

// of is the account's own key, made the first time it is needed.
func (s *keyStore) of(a Account) (*signingKey, error) {
	s.making.Lock()
	defer s.making.Unlock()
	path := join(s.dir, fmt.Sprintf("%d.json", a.UID))
	var stored storedKey
	err := readStored(path, &stored, "uid", "user", "algorithm", "private_key")
	switch {
	case err == nil:
		if err := onlyReadableBy(path, s.trusted); err != nil {
			return nil, err
		}
		if stored.UID != a.UID || stored.Algorithm != algorithm {
			return nil, fmt.Errorf("%s: not the key of this account", path)
		}
		if stored.User == a.Name {
			return signingKeyFrom(stored.PrivateKey)
		}
	// Never replaced because of an error: the old one is enrolled.
	case !missing(err):
		return nil, at(path, err)
	}
	if _, err := privateFolder(s.dir, s.trusted); err != nil {
		return nil, err
	}
	key, err := generateKey()
	if err != nil {
		return nil, fmt.Errorf("no key can be made: %w", err)
	}
	b, err := encode(storedKey{a.UID, a.Name, algorithm, key})
	if err != nil {
		return nil, at(path, err)
	}
	if err := writeAtomic(path, b, 0o600); err != nil {
		return nil, at(path, err)
	}
	return signingKeyFrom(key)
}

// onlyReadableBy fails when others can change or read a file with a secret.
func onlyReadableBy(path string, trusted uint32) error {
	real, err := canonical(path)
	if err != nil {
		return at(path, err)
	}
	if err := onlyChangeableBy(real, trusted); err != nil {
		return err
	}
	m, err := stat(real)
	if err != nil {
		return at(path, err)
	}
	if m.Mode&0o077 != 0 {
		return fmt.Errorf("%s can be read by others", path)
	}
	return nil
}
