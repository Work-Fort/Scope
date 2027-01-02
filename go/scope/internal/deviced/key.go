// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

// deviceKey is the key of one enrollment. One in a TPM would be another of these, with
// its own Protection.
type deviceKey interface {
	Public() *sentinelv1.DevicePublicKey
	Protection() sentinelv1.KeyProtection
	Sign(message []byte) ([]byte, error)
	// Seal is what the store keeps to open the key again.
	Seal() ([]byte, error)
}

// softwareKey is in a file that only root can read.
type softwareKey struct {
	private ed25519.PrivateKey
	spki    []byte
}

func newSoftwareKey() (*softwareKey, error) {
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	return softwareKeyOf(private)
}

func softwareKeyOf(private ed25519.PrivateKey) (*softwareKey, error) {
	spki, err := x509.MarshalPKIXPublicKey(private.Public())
	return &softwareKey{private, spki}, err
}

func (k *softwareKey) Public() *sentinelv1.DevicePublicKey {
	return &sentinelv1.DevicePublicKey{Algorithm: sentinelv1.KeyEd25519, SpkiDer: k.spki}
}

func (k *softwareKey) Protection() sentinelv1.KeyProtection { return sentinelv1.SoftwareRootOnly }

func (k *softwareKey) Sign(message []byte) ([]byte, error) {
	return ed25519.Sign(k.private, message), nil
}

func (k *softwareKey) Seal() ([]byte, error) {
	der, err := x509.MarshalPKCS8PrivateKey(k.private)
	if err != nil {
		return nil, err
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), nil
}

func openKey(sealed []byte) (deviceKey, error) {
	block, _ := pem.Decode(sealed)
	if block == nil || block.Type != "PRIVATE KEY" {
		return nil, errors.New("the device key can't be read")
	}
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, err
	}
	private, ok := key.(ed25519.PrivateKey)
	if !ok {
		return nil, errors.New("the device key has another kind")
	}
	return softwareKeyOf(private)
}

func digest(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func thumbprint(k deviceKey) string { return digest(k.Public().SpkiDer) }

// The lines that are signed: see binding.proto.

func join(lines ...string) ([]byte, error) {
	for _, l := range lines {
		if strings.ContainsAny(l, "\r\n") {
			return nil, errors.New("a signed value has a line break")
		}
	}
	return []byte(strings.Join(lines, "\n")), nil
}

func claimLines(code, thumbprint string, protection sentinelv1.KeyProtection) ([]byte, error) {
	return join("workfort.sentinel.v1.claim", digest([]byte(code)), thumbprint, protection.String())
}

func confirmLines(claim string, challenge []byte, b *sentinelv1.EnrollmentBinding) ([]byte, error) {
	return join("workfort.sentinel.v1.confirm", claim, digest(challenge), b.FortId, b.DeviceId, strconv.FormatInt(b.EnrollmentGeneration, 10), b.DeviceKeyThumbprint, b.Scope.String())
}

// requestLines: the signature of p isn't looked at.
func requestLines(name string, body []byte, credential string, p *sentinelv1.DeviceRequestProof) ([]byte, error) {
	hash := ""
	if credential != "" {
		hash = digest([]byte(credential))
	}
	return join("workfort.sentinel.v1.request", name, p.FortId, p.DeviceId, strconv.FormatInt(p.EnrollmentGeneration, 10), digest(body), hash, p.Nonce, strconv.FormatInt(p.IssuedAtUnix, 10))
}

func sign(k deviceKey, lines []byte, err error) ([]byte, error) {
	if err != nil {
		return nil, err
	}
	s, err := k.Sign(lines)
	if err != nil {
		return nil, fmt.Errorf("signing with the device key: %w", err)
	}
	return s, nil
}
