// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import (
	"bytes"
	"crypto/ecdh"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"filippo.io/age"
	"golang.org/x/crypto/chacha20poly1305"
)

// Unlocking one secret for one recipient.
//
// The key unwraps an age identity (age-plugin-yubikey's piv-p256 stanza). That identity
// opens the encrypted document, the one selected secret is sealed to the pinned
// recipient, and everything else is wiped. The identity and the plaintext never leave
// this file.

const (
	pivStanza    = "piv-p256"
	maxPlaintext = 4 << 20
)

type SecretUnlock struct {
	// DocumentName is shown to the person.
	DocumentName string
	// WrappedIdentity is the age file that holds the identity, wrapped to the hardware keys.
	WrappedIdentity []byte
	Document        []byte
	// Format is the name of the [DocumentFormat].
	Format string
	// Selector says where the secret is in the document.
	Selector []string
	// Recipient is an age1… or age1pq1… recipient. It has to be a pinned one.
	Recipient string
}

// UnlockProfile is what this app allows for one enrolled unlock key. Pinned in the app
// or its managed settings: a request can't bring its own.
type UnlockProfile struct {
	Serial uint32 `json:"serial"`
	Slot   byte   `json:"slot"`
	// PublicKey is the uncompressed SEC1 point.
	PublicKey []byte    `json:"public_key"`
	Touch     TouchRule `json:"touch"`
}

// touchRule is the rule for exactly this key. One without a profile has to ask each time.
func touchRule(profiles []UnlockProfile, key PIVKey) TouchRule {
	for _, p := range profiles {
		if p.Serial == key.Serial && p.Slot == key.Slot && bytes.Equal(p.PublicKey, key.PublicKey) {
			return p.Touch
		}
	}
	return TouchAlways
}

// Open decrypts an age file with the unlocked identity. The caller overwrites the result.
type Open func(file []byte) ([]byte, error)

// DocumentFormat says how a document is opened. [AgeJSON] is built in; the owner of
// another format, such as SOPS, adds it natively.
type DocumentFormat interface {
	Name() string
	// Select returns only the selected secret, for the caller to overwrite.
	Select(document []byte, selector []string, open Open) ([]byte, error)
}

// AgeJSON is an age file with a JSON object in it.
type AgeJSON struct{}

func (AgeJSON) Name() string { return "age-json" }

func (AgeJSON) Select(document []byte, selector []string, open Open) ([]byte, error) {
	plain, err := open(document)
	if err != nil {
		return nil, err
	}
	defer clear(plain)
	if !utf8.Valid(plain) || !json.Valid(plain) {
		return nil, Rejected("unreadable document")
	}
	rest := plain
	for _, name := range selector {
		var object map[string]json.RawMessage
		err := json.Unmarshal(rest, &object)
		// Copies of ours, with the other secrets in them.
		defer func() {
			for _, value := range object {
				clear(value)
			}
		}()
		value, ok := object[name]
		if err != nil || !ok {
			return nil, Rejected("the document has no such secret")
		}
		rest = value
	}
	secret, ok := unquote(rest)
	if !ok {
		clear(secret)
		return nil, Rejected("the selected secret isn't a text")
	}
	return secret, nil
}

// unquote reads a valid JSON string into bytes: a Go string couldn't be overwritten.
func unquote(text []byte) ([]byte, bool) {
	text = bytes.TrimSpace(text)
	if len(text) < 2 || text[0] != '"' {
		return nil, false
	}
	text = text[1 : len(text)-1]
	out := make([]byte, 0, len(text)) // never shorter than what it stands for
	unit := func(at int) (rune, bool) {
		if at+6 > len(text) || text[at] != '\\' || text[at+1] != 'u' {
			return 0, false
		}
		n, err := strconv.ParseUint(string(text[at+2:at+6]), 16, 16)
		return rune(n), err == nil
	}
	for i := 0; i < len(text); i++ {
		if text[i] != '\\' {
			out = append(out, text[i])
			continue
		}
		if at := strings.IndexByte(`"\/bfnrt`, text[i+1]); at >= 0 {
			out = append(out, "\"\\/\b\f\n\r\t"[at])
			i++
			continue
		}
		r, ok := unit(i)
		if !ok {
			return out, false
		}
		i += 5
		if utf16.IsSurrogate(r) {
			low, ok := unit(i + 1)
			if r = utf16.DecodeRune(r, low); !ok || r == utf8.RuneError {
				return out, false
			}
			i += 6
		}
		out = utf8.AppendRune(out, r)
	}
	return out, true
}

// checkUnlock is everything that can be checked before the key is touched.
func checkUnlock(u SecretUnlock, keys []PIVKey, pinned []string) error {
	if !slices.Contains(pinned, u.Recipient) {
		return Rejected("the recipient isn't a pinned one")
	}
	if _, err := parseRecipient(u.Recipient); err != nil {
		return err
	}
	if len(u.Selector) == 0 || slices.Contains(u.Selector, "") {
		return Rejected("it doesn't say which secret")
	}
	if len(keys) == 0 {
		return Rejected("it names no key")
	}
	return nil
}

// shortened: an age1pq1… recipient has about 2000 characters. Nobody can compare that,
// and it would push the rest off the screen. Its fingerprint covers all of it.
func shortened(recipient string) string {
	if n := len(recipient); n > 100 { // a parsed recipient is ASCII
		return recipient[:24] + "…" + recipient[n-12:]
	}
	return recipient
}

func (u SecretUnlock) lines() []Line {
	return []Line{
		{Name: "Document", Value: u.DocumentName},
		{Name: "Secret", Value: strings.Join(u.Selector, " → ")},
		{Name: "Sealed for", Value: shortened(u.Recipient)},
		{Name: "Recipient fingerprint", Value: fingerprint([]byte(u.Recipient))},
		{Name: "Document fingerprint", Value: fingerprint(u.Document)},
	}
}

// runUnlock runs the whole path. dispatch is called right before the key is asked.
func runUnlock(u SecretUnlock, format DocumentFormat, card *unlockedCard, key PIVKey, dispatch func() error) ([]byte, error) {
	wrapped, err := findStanza(u.WrappedIdentity, key)
	if err != nil {
		return nil, err
	}
	if err := dispatch(); err != nil {
		return nil, err
	}
	shared, err := card.agreeP256(wrapped.point)
	if err != nil {
		return nil, err
	}
	fileKey, err := wrapped.open(shared, key)
	clear(shared)
	if err != nil {
		return nil, err
	}
	text, err := decryptAge(u.WrappedIdentity, age.NewInjectedFileKeyIdentity(fileKey))
	clear(fileKey)
	if err != nil {
		return nil, err
	}
	identity, err := parseIdentity(text)
	clear(text)
	if err != nil {
		return nil, err
	}
	secret, err := format.Select(u.Document, u.Selector, func(file []byte) ([]byte, error) { return decryptAge(file, identity) })
	defer clear(secret)
	if err != nil {
		return nil, known(err, Rejected("the document can't be opened"))
	}
	recipient, err := parseRecipient(u.Recipient)
	if err != nil {
		return nil, err
	}
	var sealed bytes.Buffer
	w, err := age.Encrypt(&sealed, recipient)
	if err == nil {
		_, err = w.Write(secret)
		err = errors.Join(err, w.Close())
	}
	if err != nil {
		return nil, Rejected("it can't be sealed")
	}
	return sealed.Bytes(), nil
}

func decryptAge(file []byte, identity age.Identity) ([]byte, error) {
	failed := Rejected("the encrypted data can't be opened")
	r, err := age.Decrypt(bytes.NewReader(file), identity)
	if err != nil {
		return nil, failed
	}
	// Its size is bounded by the file's, so it never grows and leaves a copy.
	plain := make([]byte, min(len(file), maxPlaintext)+1)
	n, err := io.ReadFull(r, plain)
	if err != io.ErrUnexpectedEOF && err != io.EOF {
		clear(plain)
		return nil, failed
	}
	return plain[:n], nil
}

func parseIdentity(text []byte) (age.Identity, error) {
	bad := Rejected("the wrapped identity can't be read")
	var found []byte
	for line := range bytes.Lines(text) {
		line = bytes.TrimSpace(line)
		if len(line) == 0 || line[0] == '#' {
			continue
		}
		if found != nil {
			return nil, bad
		}
		found = line
	}
	// The library takes strings, which stay in memory until they are collected.
	if id, err := age.ParseHybridIdentity(string(found)); err == nil {
		return id, nil
	}
	if id, err := age.ParseX25519Identity(string(found)); err == nil {
		return id, nil
	}
	return nil, bad
}

func parseRecipient(text string) (age.Recipient, error) {
	if r, err := age.ParseHybridRecipient(text); err == nil {
		return r, nil
	}
	if r, err := age.ParseX25519Recipient(text); err == nil {
		return r, nil
	}
	return nil, Rejected("the recipient can't be read")
}

// wrappedKey is the piv-p256 stanza of one key: tag, ephemeral point, wrapped file key.
type wrappedKey struct {
	point      []byte // uncompressed, as the key wants it
	compressed []byte
	body       []byte
}

func compressP256(point []byte) ([]byte, bool) {
	if _, err := ecdh.P256().NewPublicKey(point); err != nil { // not on the curve
		return nil, false
	}
	return append([]byte{2 | point[64]&1}, point[1:33]...), true
}

func (w *wrappedKey) open(shared []byte, key PIVKey) ([]byte, error) {
	own, ok := compressP256(key.PublicKey)
	if !ok {
		return nil, Rejected("the enrolled public key isn't valid")
	}
	wrapping, err := hkdf.Key(sha256.New, shared, slices.Concat(w.compressed, own), pivStanza, chacha20poly1305.KeySize)
	if err != nil {
		return nil, ErrWrongKey
	}
	defer clear(wrapping)
	fileKey, err := must(chacha20poly1305.New(wrapping)).Open(nil, make([]byte, chacha20poly1305.NonceSize), w.body, nil)
	if err != nil {
		return nil, ErrWrongKey
	}
	return fileKey, nil
}

// finder reads the stanzas of a file and never opens it.
type finder struct {
	tag   string
	found *age.Stanza
}

func (f *finder) Unwrap(stanzas []*age.Stanza) ([]byte, error) {
	for _, s := range stanzas {
		if f.found == nil && s.Type == pivStanza && len(s.Args) == 2 && s.Args[0] == f.tag {
			f.found = s
		}
	}
	return nil, age.ErrIncorrectIdentity
}

// findStanza reads the stanza for this key, without the key's help: whether the
// identity is wrapped to it at all.
func findStanza(file []byte, key PIVKey) (*wrappedKey, error) {
	bad := Rejected("the wrapped identity can't be read")
	own, ok := compressP256(key.PublicKey)
	if !ok {
		return nil, Rejected("the enrolled public key isn't valid")
	}
	tag := sha256.Sum256(own)
	f := &finder{tag: base64.RawStdEncoding.EncodeToString(tag[:4])}
	_, err := age.Decrypt(bytes.NewReader(file), f)
	var none *age.NoIdentityMatchError
	if !errors.As(err, &none) {
		return nil, bad
	}
	if f.found == nil {
		return nil, ErrWrongKey
	}
	compressed, err := base64.RawStdEncoding.Strict().DecodeString(f.found.Args[1])
	if err != nil || len(compressed) != 33 || len(f.found.Body) != 32 {
		return nil, bad
	}
	x, y := elliptic.UnmarshalCompressed(elliptic.P256(), compressed)
	if x == nil {
		return nil, bad
	}
	point := append([]byte{4}, make([]byte, 64)...)
	x.FillBytes(point[1:33])
	y.FillBytes(point[33:])
	return &wrappedKey{point, compressed, f.found.Body}, nil
}
