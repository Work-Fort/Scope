// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import (
	"bytes"
	"crypto/sha256"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

// RequestID is the only thing web content can pass in. It is looked up, never
// interpreted.
type RequestID struct{ id string }

func ParseRequestID(id string) (RequestID, error) {
	odd := func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-')
	}
	if len(id) < 1 || len(id) > 64 || strings.ContainsFunc(id, odd) {
		return RequestID{}, Rejected("not a request ID")
	}
	return RequestID{id}, nil
}

func (r RequestID) String() string { return r.id }

// Binding is a request as its service states it: what to do, for whom, and with
// which keys. Only a [BindingSource] makes one.
type Binding struct {
	RequestID string
	Revision  uint64
	// Unix seconds.
	IssuedAt, ExpiresAt uint64
	// Identity is the signed-in person the request is for.
	Identity string
	// Target is what the operation acts on, such as a host or a service.
	Target    string
	Operation Operation
}

// Operation is one of the three capabilities, with the keys enrolled for it:
// [Approve], [SignCertificate] or [Unlock]. The person picks one of the keys in the
// native screen; the others are for recovery.
type Operation interface {
	keyLabels() []string
	clone() Operation
	write(*canonical)
}

type Approve struct {
	Approval Approval
	Keys     []FIDOKey
}

// SignCertificate: each key belongs to an issuer of its own, so each has its own
// certificate.
type SignCertificate struct{ Choices []CertificateRequest }

type Unlock struct {
	Unlock SecretUnlock
	Keys   []PIVKey
}

func labels[T any](of []T, label func(T) string) (out []string) {
	for _, x := range of {
		out = append(out, label(x))
	}
	return out
}

func (o Approve) keyLabels() []string {
	return labels(o.Keys, func(k FIDOKey) string { return k.Label })
}
func (o SignCertificate) keyLabels() []string {
	return labels(o.Choices, func(c CertificateRequest) string { return c.Key.Label })
}
func (o Unlock) keyLabels() []string { return labels(o.Keys, func(k PIVKey) string { return k.Label }) }

func (o Approve) clone() Operation {
	o.Keys = slices.Clone(o.Keys)
	for i := range o.Keys {
		k := &o.Keys[i]
		k.CredentialID, k.PublicKey = bytes.Clone(k.CredentialID), bytes.Clone(k.PublicKey)
	}
	return o
}

func (o SignCertificate) clone() Operation {
	o.Choices = slices.Clone(o.Choices)
	for i := range o.Choices {
		c := &o.Choices[i]
		c.Key.PublicKey, c.CSR, c.TBS = bytes.Clone(c.Key.PublicKey), bytes.Clone(c.CSR), bytes.Clone(c.TBS)
	}
	return o
}

func (o Unlock) clone() Operation {
	o.Keys = slices.Clone(o.Keys)
	for i := range o.Keys {
		o.Keys[i].PublicKey = bytes.Clone(o.Keys[i].PublicKey)
	}
	u := &o.Unlock
	u.WrappedIdentity, u.Document, u.Selector = bytes.Clone(u.WrappedIdentity), bytes.Clone(u.Document), slices.Clone(u.Selector)
	return o
}

// canonical writes JSON exactly as the Rust crate does (serde_json), because the
// digest of a request has to be the same for its verifier and for both apps.
type canonical struct {
	out []byte
	bad bool
}

func (c *canonical) raw(s string) { c.out = append(c.out, s...) }
func (c *canonical) name(s string) {
	if last := c.out[len(c.out)-1]; last != '{' {
		c.raw(",")
	}
	c.raw(`"` + s + `":`)
}
func (c *canonical) number(name string, n uint64) {
	c.name(name)
	c.out = strconv.AppendUint(c.out, n, 10)
}
func (c *canonical) bytes(name string, b []byte) {
	c.name(name)
	list(c, b, func(x byte) { c.out = strconv.AppendUint(c.out, uint64(x), 10) })
}
func (c *canonical) string(name, s string) {
	c.name(name)
	c.text(s)
}

func (c *canonical) text(s string) {
	c.bad = c.bad || !utf8.ValidString(s)
	c.raw(`"`)
	for i := range len(s) {
		switch b := s[i]; {
		case b == '"' || b == '\\':
			c.out = append(c.out, '\\', b)
		case b == '\b':
			c.raw(`\b`)
		case b == '\t':
			c.raw(`\t`)
		case b == '\n':
			c.raw(`\n`)
		case b == '\f':
			c.raw(`\f`)
		case b == '\r':
			c.raw(`\r`)
		case b < 0x20:
			const digits = "0123456789abcdef"
			c.raw(`\u00`)
			c.out = append(c.out, digits[b>>4], digits[b&15])
		default:
			c.out = append(c.out, b)
		}
	}
	c.raw(`"`)
}

func list[T any](c *canonical, of []T, write func(T)) {
	c.raw("[")
	for i, x := range of {
		if i > 0 {
			c.raw(",")
		}
		write(x)
	}
	c.raw("]")
}

func (c *canonical) pivKey(k PIVKey) {
	c.raw("{")
	c.string("label", k.Label)
	c.number("serial", uint64(k.Serial))
	c.number("slot", uint64(k.Slot))
	c.bytes("public_key", k.PublicKey)
	c.raw("}")
}

func (o Approve) write(c *canonical) {
	c.string("type", "approve")
	c.name("approval")
	c.raw("{")
	c.string("action", o.Approval.Action)
	c.bytes("challenge", o.Approval.Challenge[:])
	c.raw("}")
	c.name("keys")
	list(c, o.Keys, func(k FIDOKey) {
		c.raw("{")
		c.string("label", k.Label)
		c.bytes("credential_id", k.CredentialID)
		c.bytes("public_key", k.PublicKey)
		c.number("sign_count", uint64(k.SignCount))
		c.raw("}")
	})
}

func (o SignCertificate) write(c *canonical) {
	c.string("type", "sign_certificate")
	c.name("choices")
	list(c, o.Choices, func(r CertificateRequest) {
		c.raw("{")
		c.string("profile", r.Profile)
		c.name("key")
		c.pivKey(r.Key)
		c.bytes("csr", r.CSR)
		c.bytes("tbs", r.TBS)
		c.raw("}")
	})
}

func (o Unlock) write(c *canonical) {
	c.string("type", "unlock")
	c.name("unlock")
	c.raw("{")
	c.string("document_name", o.Unlock.DocumentName)
	c.bytes("wrapped_identity", o.Unlock.WrappedIdentity)
	c.bytes("document", o.Unlock.Document)
	c.string("format", o.Unlock.Format)
	c.name("selector")
	list(c, o.Unlock.Selector, c.text)
	c.string("recipient", o.Unlock.Recipient)
	c.raw("}")
	c.name("keys")
	list(c, o.Keys, c.pivKey)
}

// Digest covers every field, so consent to it is consent to these exact bytes.
func (b *Binding) Digest() ([32]byte, error) {
	text, err := b.canonical()
	if err != nil {
		return [32]byte{}, err
	}
	return sha256.Sum256(text), nil
}

func (b *Binding) canonical() ([]byte, error) {
	if b.Operation == nil {
		return nil, Rejected("unreadable request")
	}
	c := &canonical{}
	c.raw("{")
	c.string("request_id", b.RequestID)
	c.number("revision", b.Revision)
	c.number("issued_at", b.IssuedAt)
	c.number("expires_at", b.ExpiresAt)
	c.string("identity", b.Identity)
	c.string("target", b.Target)
	c.name("operation")
	c.raw("{")
	b.Operation.write(c)
	c.raw("}}")
	if c.bad {
		return nil, Rejected("unreadable request")
	}
	return c.out, nil
}

func (b *Binding) check(id RequestID, now uint64) error {
	switch {
	case id.id == "" || b.RequestID != id.id:
		return Stale("another request was returned")
	case b.IssuedAt > now && b.IssuedAt-now > maxClockSkew, b.IssuedAt >= b.ExpiresAt:
		return Stale("its dates aren't valid")
	case now >= b.ExpiresAt:
		return Stale("it has expired")
	case strings.TrimSpace(b.Identity) == "" || strings.TrimSpace(b.Target) == "":
		return Rejected("it doesn't say who and what it is for")
	}
	return nil
}

// maxClockSkew is how far the clocks of the service and this device may differ, in
// seconds.
const maxClockSkew = 60

// Outcome goes back to the service: [Approved], [Certificate] or [Sealed]. Nothing in
// it is secret: Sealed can be opened only by the pinned recipient.
type Outcome interface{ outcome() }

type Approved struct {
	CredentialID      []byte
	ClientDataHash    [32]byte
	AuthenticatorData []byte
	Signature         []byte
}

type Certificate struct{ DER []byte }

type Sealed struct {
	Recipient string
	Sealed    []byte
}

func (Approved) outcome()    {}
func (Certificate) outcome() {}
func (Sealed) outcome()      {}

// RemoteOutcome is what the service knows about a request.
type RemoteOutcome int

const (
	// Pending: it has no result (yet).
	Pending RemoteOutcome = iota
	// Closed: it has no result, and says that none will be accepted for this ID.
	Closed
	// Completed: it has the result.
	Completed
)

// BindingSource is the authenticated connection to the service that owns the request.
// It uses the native session; web content has no part in it.
type BindingSource interface {
	Fetch(RequestID) (*Binding, error)
	Status(RequestID) (RemoteOutcome, error)
	// Deliver hands over the result for this revision, at most once.
	Deliver(id RequestID, revision uint64, outcome Outcome) error
}

// NotConnected refuses every request: no service hands them out yet, because the
// contract for that is still to be reviewed (docs/hardware-key.md).
type NotConnected struct{}

var errNotConnected = Service("this fort has no hardware-key requests yet")

func (NotConnected) Fetch(RequestID) (*Binding, error)        { return nil, errNotConnected }
func (NotConnected) Status(RequestID) (RemoteOutcome, error)  { return Pending, errNotConnected }
func (NotConnected) Deliver(RequestID, uint64, Outcome) error { return errNotConnected }
