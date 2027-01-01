// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/hex"
	"fmt"
	"net"
	"slices"
	"strings"
	"time"

	"golang.org/x/crypto/cryptobyte"
	tags "golang.org/x/crypto/cryptobyte/asn1"
)

// What gets signed is the certificate's TBSCertificate, never the CSR. The service's own
// checks aren't enough: every field is compared here with the pinned [Profile], and
// anything the profile doesn't name is refused.
//
// The DER is read here and not by crypto/x509, which skips what it doesn't know.

var (
	// AlgorithmIdentifier of ECDSA with SHA-384, and of a P-384 public key.
	ecdsaSHA384 = []byte{0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03}
	p384Key     = []byte{0x30, 0x10, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x22}
)

// The extensions of a CA certificate, by the last number of 2.5.29.x.
const (
	subjectKeyID      = 14
	keyUsage          = 15
	basicConstraints  = 19
	nameConstraints   = 30
	authorityKeyID    = 35
	policyConstraints = 36
	extendedKeyUsage  = 37
)

// Profile is what a certificate has to be. Pinned in the app or its managed settings,
// apart from the request, so a request can't bring rules of its own.
type Profile struct {
	Name string `json:"name"`
	// Issuers are the certificates that may sign, Root the one above them, in DER.
	Issuers [][]byte `json:"issuers"`
	Root    []byte   `json:"root"`
	// Subject and SubjectPublicKey are the DER of Name and SubjectPublicKeyInfo.
	Subject          []byte `json:"subject"`
	SubjectPublicKey []byte `json:"subject_public_key"`
	MaxValiditySecs  uint64 `json:"max_validity_secs"`
	// PathLen is the longest path. A certificate without one is refused.
	PathLen uint8 `json:"path_len"`
	// NameConstraints is the DER of the exact extension, or nil: there must be none.
	NameConstraints []byte `json:"name_constraints"`
}

// CertificateRequest is one certificate to sign, with the key that belongs to its issuer.
type CertificateRequest struct {
	// Profile is the name of the pinned [Profile].
	Profile string
	Key     PIVKey
	// CSR is the PKCS#10 request, as proof that the subject has its private key. It may be
	// empty: the pinned Subject and SubjectPublicKey alone then say whose certificate it is.
	CSR []byte
	// TBS is the DER of the exact TBSCertificate.
	TBS []byte
}

// checkedCertificate passed every check; lines are what to show about it.
type checkedCertificate struct {
	tbs          []byte
	issuer, root *certificate
	lines        []Line
}

type extension struct {
	critical bool
	value    []byte
}

// tbsCertificate has the fields' DER, where the DER is what gets compared.
type tbsCertificate struct {
	raw                []byte
	serial             []byte
	issuer, subject    []byte
	notBefore          time.Time
	notAfter           time.Time
	publicKey          []byte // SubjectPublicKeyInfo
	extensions         map[int]extension
	unknown, duplicate bool // extensions
	unknownCritical    bool
}

type certificate struct {
	tbs       *tbsCertificate
	signature []byte
}

// readSigned splits SEQUENCE { content, ECDSA with SHA-384, BIT STRING }.
func readSigned(der []byte) (content, signature []byte, ok bool) {
	in := cryptobyte.String(der)
	var seq, body, algorithm cryptobyte.String
	ok = in.ReadASN1(&seq, tags.SEQUENCE) && in.Empty() &&
		seq.ReadASN1Element(&body, tags.SEQUENCE) && seq.ReadASN1Element(&algorithm, tags.SEQUENCE) &&
		seq.ReadASN1BitStringAsBytes(&signature) && seq.Empty() && bytes.Equal(algorithm, ecdsaSHA384)
	return body, signature, ok
}

func readCertificate(der []byte) (*certificate, error) {
	content, signature, ok := readSigned(der)
	if !ok {
		return nil, Rejected("a certificate can't be read")
	}
	tbs, err := readTBS(content)
	if err != nil {
		return nil, err
	}
	return &certificate{tbs, signature}, nil
}

// readTBS accepts one encoding only, so what is shown is what is signed.
func readTBS(der []byte) (*tbsCertificate, error) {
	unreadable := Rejected("the certificate can't be read or isn't in canonical form")
	in := cryptobyte.String(der)
	var seq, version, serial, algorithm, issuer, validity, subject, publicKey cryptobyte.String
	if !in.ReadASN1(&seq, tags.SEQUENCE) || !in.Empty() {
		return nil, unreadable
	}
	if !seq.ReadASN1(&version, tags.Tag(0).ContextSpecific().Constructed()) || !bytes.Equal(version, []byte{0x02, 0x01, 0x02}) {
		return nil, Rejected("the certificate isn't version 3")
	}
	if !seq.ReadASN1(&serial, tags.INTEGER) || !shortest(serial) || !seq.ReadASN1Element(&algorithm, tags.SEQUENCE) {
		return nil, unreadable
	}
	if !bytes.Equal(algorithm, ecdsaSHA384) {
		return nil, Rejected("the signature algorithm isn't ECDSA with SHA-384")
	}
	t := &tbsCertificate{raw: der, serial: serial, extensions: map[int]extension{}}
	if !seq.ReadASN1Element(&issuer, tags.SEQUENCE) || !seq.ReadASN1(&validity, tags.SEQUENCE) ||
		!readTime(&validity, &t.notBefore) || !readTime(&validity, &t.notAfter) || !validity.Empty() ||
		!seq.ReadASN1Element(&subject, tags.SEQUENCE) || !seq.ReadASN1Element(&publicKey, tags.SEQUENCE) {
		return nil, unreadable
	}
	t.issuer, t.subject, t.publicKey = issuer, subject, publicKey
	if seq.PeekASN1Tag(tags.Tag(1).ContextSpecific()) || seq.PeekASN1Tag(tags.Tag(2).ContextSpecific()) {
		return nil, Rejected("the certificate has unique identifiers")
	}
	if seq.Empty() {
		return t, nil
	}
	var outer, all cryptobyte.String
	if !seq.ReadASN1(&outer, tags.Tag(3).ContextSpecific().Constructed()) || !seq.Empty() ||
		!outer.ReadASN1(&all, tags.SEQUENCE) || !outer.Empty() {
		return nil, unreadable
	}
	for !all.Empty() {
		var one, oid, value cryptobyte.String
		var e extension
		if !all.ReadASN1(&one, tags.SEQUENCE) || !one.ReadASN1(&oid, tags.OBJECT_IDENTIFIER) {
			return nil, unreadable
		}
		// "Not critical" is said by leaving it out.
		if one.PeekASN1Tag(tags.BOOLEAN) && (!one.ReadASN1Boolean(&e.critical) || !e.critical) {
			return nil, unreadable
		}
		if !one.ReadASN1(&value, tags.OCTET_STRING) || !one.Empty() {
			return nil, unreadable
		}
		e.value = value
		if len(oid) != 3 || oid[0] != 0x55 || oid[1] != 0x1d {
			t.unknown, t.unknownCritical = true, t.unknownCritical || e.critical
			continue
		}
		number := int(oid[2])
		_, twice := t.extensions[number]
		t.duplicate = t.duplicate || twice
		t.extensions[number] = e
	}
	return t, nil
}

func shortest(integer []byte) bool {
	return len(integer) > 0 && (len(integer) == 1 || !(integer[0] == 0 && integer[1] < 0x80) && !(integer[0] == 0xff && integer[1] >= 0x80))
}

// readTime takes the two forms of DER, with seconds and in UTC.
func readTime(in *cryptobyte.String, out *time.Time) bool {
	var text cryptobyte.String
	var tag tags.Tag
	if !in.ReadAnyASN1(&text, &tag) {
		return false
	}
	s, layout := string(text), "20060102150405Z"
	switch {
	case tag == tags.UTCTime && len(s) == 13:
		if s[0] >= '5' {
			s = "19" + s
		} else {
			s = "20" + s
		}
	case tag == tags.GeneralizedTime && len(s) == 15:
	default:
		return false
	}
	t, err := time.Parse(layout, s)
	*out = t
	return err == nil && t.Format(layout) == s && t.Unix() >= 0
}

func checkCertificate(request CertificateRequest, profile *Profile, now uint64) (*checkedCertificate, error) {
	if request.Profile != profile.Name {
		return nil, Rejected("no pinned profile fits this certificate")
	}
	tbs, err := readTBS(request.TBS)
	if err != nil {
		return nil, err
	}
	if n := len(tbs.serial); n < 8 || n > 20 || tbs.serial[0]&0x80 != 0 {
		return nil, Rejected("the serial number is too short or negative")
	}
	root, err := readCertificate(profile.Root)
	if err != nil {
		return nil, Rejected("the pinned root can't be read")
	}
	issuer, err := findIssuer(profile, tbs.issuer, request.Key)
	if err != nil {
		return nil, err
	}
	if err := checkCALink(issuer, root, now); err != nil {
		return nil, err
	}
	if !bytes.Equal(tbs.subject, profile.Subject) {
		return nil, Rejected("the subject isn't the approved one")
	}
	if !bytes.Equal(tbs.publicKey, profile.SubjectPublicKey) {
		return nil, Rejected("the public key isn't the approved one")
	}
	if err := checkCSR(request.CSR, tbs, profile); err != nil {
		return nil, err
	}
	from, until := uint64(tbs.notBefore.Unix()), uint64(tbs.notAfter.Unix())
	switch {
	case from > now && from-now > maxClockSkew, until <= now, from >= until:
		return nil, Rejected("the certificate isn't valid now")
	case until-from > profile.MaxValiditySecs:
		return nil, Rejected("the certificate is valid for too long")
	case tbs.notAfter.After(issuer.tbs.notAfter):
		return nil, Rejected("the certificate outlives its issuer")
	}
	if err := checkExtensions(tbs, issuer, profile); err != nil {
		return nil, err
	}

	length, _ := pathLen(tbs.extensions[basicConstraints].value)
	limits := "none"
	if profile.NameConstraints != nil {
		if limits, err = nameLimits(profile.NameConstraints); err != nil {
			return nil, err
		}
	}
	subjectName, err := nameText(tbs.subject)
	if err != nil {
		return nil, err
	}
	issuerName, err := nameText(tbs.issuer)
	if err != nil {
		return nil, err
	}
	return &checkedCertificate{tbs: tbs.raw, issuer: issuer, root: root, lines: []Line{
		{Name: "Certificate for", Value: subjectName},
		{Name: "Signed by", Value: issuerName},
		{Name: "Valid from", Value: tbs.notBefore.Format(time.RFC3339)},
		{Name: "Valid until", Value: tbs.notAfter.Format(time.RFC3339)},
		{Name: "May issue", Value: mayIssue(length)},
		{Name: "Key usage", Value: "sign certificates and revocation lists"},
		{Name: "Fingerprint", Value: fingerprint(tbs.publicKey)},
		{Name: "Serial number", Value: hex.EncodeToString(tbs.serial)},
		{Name: "Name limits", Value: limits},
		{Name: "Checked against", Value: profile.Name},
	}}, nil
}

func mayIssue(pathLen uint8) string {
	if pathLen == 0 {
		return "end certificates only, no further CAs"
	}
	return fmt.Sprintf("certificates, with up to %d CAs below it", pathLen)
}

func (c *checkedCertificate) digest() [48]byte { return sha512.Sum384(c.tbs) }

// finish puts the certificate together, with the checked bytes as they are, and
// verifies it up to the pinned root.
func (c *checkedCertificate) finish(signature []byte) ([]byte, error) {
	var b cryptobyte.Builder
	b.AddASN1(tags.SEQUENCE, func(b *cryptobyte.Builder) {
		b.AddBytes(c.tbs)
		b.AddBytes(ecdsaSHA384)
		b.AddASN1BitString(signature)
	})
	der, err := b.Bytes()
	if err != nil {
		return nil, Rejected("the signature can't be read")
	}
	if err := c.verify(der); err != nil {
		return nil, err
	}
	return der, nil
}

// verify: der is the certificate that was checked, signed under the pinned root.
func (c *checkedCertificate) verify(der []byte) error {
	signed, err := readCertificate(der)
	if err != nil {
		return Rejected("the signed certificate can't be read")
	}
	if !bytes.Equal(signed.tbs.raw, c.tbs) {
		return Rejected("the signed certificate differs from the approved one")
	}
	for _, x := range [][2]*certificate{{signed, c.issuer}, {c.issuer, c.root}, {c.root, c.root}} {
		if err := x[0].verify(x[1]); err != nil {
			return err
		}
	}
	return nil
}

func findIssuer(profile *Profile, name []byte, key PIVKey) (*certificate, error) {
	for _, der := range profile.Issuers {
		issuer, err := readCertificate(der)
		if err != nil {
			return nil, Rejected("a pinned issuer can't be read")
		}
		if point, ok := p384Point(issuer.tbs.publicKey); ok && bytes.Equal(point, key.PublicKey) && bytes.Equal(issuer.tbs.subject, name) {
			return issuer, nil
		}
	}
	return nil, Rejected("the issuer or its key isn't the pinned one")
}

// checkCALink: the issuer has to be a valid CA under the root, with room for one more.
func checkCALink(issuer, root *certificate, now uint64) error {
	if err := root.verify(root); err != nil {
		return err
	}
	if err := issuer.verify(root); err != nil {
		return err
	}
	for _, ca := range []*certificate{issuer, root} {
		if now < uint64(ca.tbs.notBefore.Unix()) || now >= uint64(ca.tbs.notAfter.Unix()) {
			return Rejected("the pinned issuer or root has expired")
		}
		if ca.tbs.duplicate || !allowsCAs(ca.tbs.extensions[basicConstraints].value) || !signsCertificates(ca.tbs.extensions[keyUsage].value) {
			return Rejected("the pinned issuer may not sign CA certificates")
		}
	}
	if !bytes.Equal(issuer.tbs.issuer, root.tbs.subject) {
		return Rejected("the pinned issuer isn't under the pinned root")
	}
	return nil
}

// allowsCAs reads BasicConstraints: a CA that may have another one below it.
func allowsCAs(der []byte) bool {
	in := cryptobyte.String(der)
	var seq cryptobyte.String
	var ca bool
	if !in.ReadASN1(&seq, tags.SEQUENCE) || !in.Empty() || !seq.ReadASN1Boolean(&ca) || !ca {
		return false
	}
	if seq.Empty() {
		return true
	}
	var length uint64
	return seq.ReadASN1Integer(&length) && seq.Empty() && length > 0
}

func signsCertificates(der []byte) bool {
	in := cryptobyte.String(der)
	var bits asn1.BitString
	return in.ReadASN1BitString(&bits) && in.Empty() && bits.At(5) == 1
}

// checkCSR: a request that is there has to be right in full. Without one, the profile has
// to pin both the subject and its key, and the certificate has to have exactly those.
func checkCSR(der []byte, tbs *tbsCertificate, profile *Profile) error {
	if len(der) == 0 {
		if len(profile.Subject) == 0 || len(profile.SubjectPublicKey) == 0 ||
			!bytes.Equal(tbs.subject, profile.Subject) || !bytes.Equal(tbs.publicKey, profile.SubjectPublicKey) {
			return Rejected("there is no certificate request, and the subject and its key aren't the pinned ones")
		}
		return nil
	}
	info, signature, ok := readSigned(der)
	var seq, version, subject, publicKey, attributes cryptobyte.String
	in := cryptobyte.String(info)
	if !ok || !in.ReadASN1(&seq, tags.SEQUENCE) || !seq.ReadASN1(&version, tags.INTEGER) || !bytes.Equal(version, []byte{0}) ||
		!seq.ReadASN1Element(&subject, tags.SEQUENCE) || !seq.ReadASN1Element(&publicKey, tags.SEQUENCE) ||
		!seq.ReadASN1(&attributes, tags.Tag(0).ContextSpecific().Constructed()) || !seq.Empty() {
		return Rejected("the certificate request can't be read")
	}
	if !bytes.Equal(publicKey, profile.SubjectPublicKey) || !bytes.Equal(subject, profile.Subject) {
		return Rejected("the certificate request is for another subject or key")
	}
	return verifyP384(info, signature, publicKey, "the certificate request doesn't prove possession of its key")
}

func checkExtensions(tbs *tbsCertificate, issuer *certificate, profile *Profile) error {
	if tbs.duplicate {
		return Rejected("the certificate has an extension twice")
	}
	if tbs.unknown {
		return Rejected("the certificate has an extension that isn't approved")
	}
	required := []int{basicConstraints, keyUsage, subjectKeyID, authorityKeyID}
	if profile.NameConstraints != nil {
		required = append(required, nameConstraints)
	}
	for _, number := range required {
		if _, ok := tbs.extensions[number]; !ok {
			return Rejected("the certificate lacks a required extension")
		}
	}
	for number, e := range tbs.extensions {
		critical := true
		switch number {
		case basicConstraints:
			// A shorter path than the pinned one allows less.
			if length, ok := pathLen(e.value); !ok || length > profile.PathLen {
				return Rejected("the CA limits aren't the approved ones")
			}
		case keyUsage: // keyCertSign and cRLSign, and nothing else
			if !bytes.Equal(e.value, []byte{0x03, 0x02, 0x01, 0x06}) {
				return Rejected("the key usage isn't the approved one")
			}
		case nameConstraints:
			if profile.NameConstraints == nil || !bytes.Equal(e.value, profile.NameConstraints) {
				return Rejected("the name limits aren't the approved ones")
			}
		case subjectKeyID:
			critical = false
			if _, ok := readKeyID(e.value); !ok {
				return Rejected("unreadable key identifier")
			}
		case authorityKeyID: // the issuer's key identifier, and nothing else
			critical = false
			id, ok := readKeyID(issuer.tbs.extensions[subjectKeyID].value)
			if !ok || !bytes.Equal(e.value, tlv(0x30, tlv(0x80, id))) {
				return Rejected("the certificate names another issuer key")
			}
		default:
			return Rejected("the certificate has an extension that isn't approved")
		}
		if e.critical != critical {
			return Rejected("an extension's critical flag is wrong")
		}
	}
	return nil
}

func readKeyID(der []byte) ([]byte, bool) {
	in := cryptobyte.String(der)
	var id cryptobyte.String
	ok := in.ReadASN1(&id, tags.OCTET_STRING) && in.Empty()
	return id, ok
}

func (c *certificate) verify(issuer *certificate) error {
	return verifyP384(c.tbs.raw, c.signature, issuer.tbs.publicKey, "a certificate's signature isn't valid")
}

// p384Point reads the point of a SubjectPublicKeyInfo.
func p384Point(der []byte) ([]byte, bool) {
	in := cryptobyte.String(der)
	var seq, algorithm cryptobyte.String
	var point []byte
	ok := in.ReadASN1(&seq, tags.SEQUENCE) && in.Empty() && seq.ReadASN1Element(&algorithm, tags.SEQUENCE) &&
		seq.ReadASN1BitStringAsBytes(&point) && seq.Empty() && bytes.Equal(algorithm, p384Key)
	return point, ok
}

func verifyP384(message, signature, publicKey []byte, why string) error {
	point, ok := p384Point(publicKey)
	if !ok {
		return Rejected("a key isn't a P-384 key")
	}
	key, err := ecdsa.ParseUncompressedPublicKey(elliptic.P384(), point)
	digest := sha512.Sum384(message)
	if err != nil || !ecdsa.VerifyASN1(key, digest[:], signature) {
		return Rejected(why)
	}
	return nil
}

func nameText(der []byte) (string, error) {
	var name pkix.RDNSequence
	if rest, err := asn1.Unmarshal(der, &name); err != nil || len(rest) > 0 {
		return "", Rejected("a name in the certificate can't be read")
	}
	return name.String(), nil
}

// nameLimits puts NameConstraints into words.
func nameLimits(der []byte) (string, error) {
	unreadable := Rejected("the pinned name limits can't be read")
	in := cryptobyte.String(der)
	var seq cryptobyte.String
	if !in.ReadASN1(&seq, tags.SEQUENCE) || !in.Empty() {
		return "", unreadable
	}
	var parts []string
	for number, word := range []string{"only ", "not "} {
		var trees cryptobyte.String
		var present bool
		if !seq.ReadOptionalASN1(&trees, &present, tags.Tag(number).ContextSpecific().Constructed()) {
			return "", unreadable
		}
		var names []string
		for !trees.Empty() {
			var tree, base cryptobyte.String
			var tag tags.Tag
			// Nothing after the name: the other two fields are not used in X.509.
			if !trees.ReadASN1(&tree, tags.SEQUENCE) || !tree.ReadAnyASN1(&base, &tag) || !tree.Empty() {
				return "", unreadable
			}
			names = append(names, generalName(byte(tag), base))
		}
		if present && len(names) == 0 {
			return "", unreadable
		}
		if present {
			parts = append(parts, word+strings.Join(names, ", "))
		}
	}
	if !seq.Empty() || len(parts) == 0 {
		return "", unreadable
	}
	return strings.Join(parts, "; "), nil
}

func generalName(tag byte, value []byte) string {
	switch {
	case tag == 0x82:
		return string(value)
	case tag == 0x81:
		return "mail " + string(value)
	case tag == 0x86:
		return "URI " + string(value)
	case tag == 0x87 && (len(value) == 8 || len(value) == 32):
		half := len(value) / 2
		return (&net.IPNet{IP: value[:half], Mask: value[half:]}).String()
	}
	return fmt.Sprintf("name of type %#x: %x", tag, value)
}

// fingerprint is in groups of four letters, which are easier to compare by eye.
func fingerprint(b []byte) string {
	sum := sha256.Sum256(b)
	text := "SHA-256"
	for pair := range slices.Chunk(sum[:], 2) {
		text += fmt.Sprintf(" %x", pair)
	}
	return text
}
