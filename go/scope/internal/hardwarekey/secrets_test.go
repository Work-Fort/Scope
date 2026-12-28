// SPDX-License-Identifier: Apache-2.0

package hardwarekey_test

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"strings"

	"filippo.io/age"
	"golang.org/x/crypto/chacha20poly1305"

	. "github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

// Synthetic secrets in the real formats: an identity wrapped the way age-plugin-yubikey
// does it, and SOPS and age documents for it.

// pivRecipient is the recipient side of age-plugin-yubikey 0.5 (format.rs).
type pivRecipient []byte

func compressed(point []byte) []byte { return concat([]byte{2 + point[64]&1}, point[1:33]) }

func (r pivRecipient) Wrap(fileKey []byte) ([]*age.Stanza, error) {
	ephemeral := get(ecdh.P256().GenerateKey(rand.Reader))
	point, own := compressed(ephemeral.PublicKey().Bytes()), compressed(r)
	shared := get(ephemeral.ECDH(get(ecdh.P256().NewPublicKey(r))))
	key := get(hkdf.Key(sha256.New, shared, concat(point, own), "piv-p256", 32))
	b64 := base64.RawStdEncoding.EncodeToString
	return []*age.Stanza{{Type: "piv-p256", Args: []string{b64(sha(own)[:4]), b64(point)},
		Body: get(chacha20poly1305.New(key)).Seal(nil, make([]byte, 12), fileKey, nil)}}, nil
}

func seal(plain []byte, to ...age.Recipient) []byte {
	var out bytes.Buffer
	w := get(age.Encrypt(&out, to...))
	get(w.Write(plain))
	check(w.Close())
	return out.Bytes()
}

func unseal(sealed []byte, with age.Identity) string {
	return string(get(io.ReadAll(get(age.Decrypt(bytes.NewReader(sealed), with)))))
}

func wrap(identity string, keys ...[]byte) []byte {
	var to []age.Recipient
	for _, k := range keys {
		to = append(to, pivRecipient(k))
	}
	return seal([]byte(identity), to...)
}

// sops is the part of SOPS v3 (JSON, age) that selecting one value needs. It stands in
// for the integration that Infrastructure owns.
type sops struct{}

func sopsGCM(key []byte) cipher.AEAD {
	return get(cipher.NewGCMWithNonceSize(get(aes.NewCipher(key)), 32))
}

func sopsValue(key []byte, plain, path string) string {
	iv := random(32)
	data := sopsGCM(key).Seal(nil, iv, []byte(plain), []byte(path))
	split := len(data) - 16
	b64 := base64.StdEncoding.EncodeToString
	return fmt.Sprintf("ENC[AES256_GCM,data:%s,iv:%s,tag:%s,type:str]", b64(data[:split]), b64(iv), b64(data[split:]))
}

func (sops) Name() string { return "sops-json" }

func (sops) Select(document []byte, selector []string, open Open) ([]byte, error) {
	bad := Rejected("unreadable document")
	var tree map[string]any
	var meta struct {
		SOPS struct{ Age []struct{ Enc []byte } }
	}
	if json.Unmarshal(document, &tree) != nil || json.Unmarshal(document, &meta) != nil || len(meta.SOPS.Age) == 0 {
		return nil, bad
	}
	key, err := open(meta.SOPS.Age[0].Enc)
	if err != nil {
		return nil, err
	}
	var value any = tree
	for _, name := range selector {
		m, _ := value.(map[string]any)
		value = m[name]
	}
	text, _ := value.(string)
	text, ok := strings.CutPrefix(strings.TrimSuffix(text, "]"), "ENC[AES256_GCM,")
	if !ok {
		return nil, bad
	}
	parts := map[string][]byte{}
	for _, p := range strings.Split(text, ",") {
		k, v, _ := strings.Cut(p, ":")
		parts[k], _ = base64.StdEncoding.DecodeString(v)
	}
	plain, err := sopsGCM(key).Open(nil, parts["iv"], concat(parts["data"], parts["tag"]), []byte(strings.Join(selector, ":")+":"))
	if err != nil {
		return nil, bad
	}
	return plain, nil
}

type secrets struct {
	identity         string // the general one. It must never show up in a result.
	recipient, other *age.HybridIdentity
	sops, ageJSON    SecretUnlock
}

// newSecrets: keys are the public points of the hardware keys' unlock slots.
func newSecrets(keys ...[]byte) *secrets {
	identity := get(age.GenerateHybridIdentity())
	s := &secrets{identity: identity.String(), recipient: get(age.GenerateHybridIdentity()), other: get(age.GenerateHybridIdentity())}
	wrapped := wrap("# synthetic\n"+s.identity+"\n", keys...)
	key := random(32)
	document := map[string]any{
		"db":   map[string]any{"password": sopsValue(key, hidden, "db:password:"), "other": sopsValue(key, another, "db:other:")},
		"sops": map[string]any{"age": []any{map[string]any{"recipient": identity.Recipient().String(), "enc": seal(key, identity.Recipient())}}},
	}
	plain := get(json.Marshal(map[string]any{"db": map[string]any{"password": hidden, "other": another}}))
	unlock := func(format string, document []byte) SecretUnlock {
		return SecretUnlock{DocumentName: "synthetic.json", WrappedIdentity: wrapped, Document: document, Format: format,
			Selector: []string{"db", "password"}, Recipient: s.recipient.Recipient().String()}
	}
	s.sops = unlock("sops-json", get(json.Marshal(document)))
	s.ageJSON = unlock("age-json", seal(plain, identity.Recipient()))
	return s
}
