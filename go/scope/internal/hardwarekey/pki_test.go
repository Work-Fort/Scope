// SPDX-License-Identifier: Apache-2.0

package hardwarekey_test

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha512"
	"encoding/asn1"
	"fmt"
	"slices"
	"time"

	. "github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

// A synthetic root, two intermediates (one per hardware key), and a subject. The DER is
// put together by hand, so that tests can also get it wrong.

var sha384ECDSA = []byte{0x30, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03}

// name is CN=cn,O=o, in the order of RFC 4514.
func name(cn, o string) []byte {
	part := func(arc byte, text string) []byte {
		return ber(0x31, ber(0x30, concat([]byte{0x06, 0x03, 0x55, 0x04, arc}, ber(0x0c, []byte(text)))))
	}
	if o == "" {
		return ber(0x30, part(3, cn))
	}
	return ber(0x30, concat(part(10, o), part(3, cn)))
}

func spki(point []byte) []byte {
	algorithm := []byte{0x30, 0x10, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x05, 0x2b, 0x81, 0x04, 0x00, 0x22}
	return ber(0x30, concat(algorithm, ber(0x03, concat([]byte{0}, point))))
}

func signDER(message []byte, key *ecdsa.PrivateKey) []byte {
	digest := sha512.Sum384(message)
	return ber(0x30, concat(message, sha384ECDSA, ber(0x03, concat([]byte{0}, get(ecdsa.SignASN1(rand.Reader, key, digest[:]))))))
}

func derTime(unix int64) []byte { return get(asn1.Marshal(time.Unix(unix, 0).UTC())) }

func ext(arc byte, critical bool, value []byte) []byte {
	body := []byte{0x06, 0x03, 0x55, 0x1d, arc}
	if critical {
		body = append(body, 0x01, 0x01, 0xff)
	}
	return ber(0x30, concat(body, ber(0x04, value)))
}

// tbs is the parts of a TBSCertificate. Tests change single ones.
type tbs struct {
	serial, issuer, subject []byte
	from, until             int64
	publicKey               []byte
	extensions              [][]byte
}

func (t tbs) der() []byte {
	return ber(0x30, concat(ber(0xa0, []byte{0x02, 0x01, 0x02}), ber(0x02, t.serial), sha384ECDSA, t.issuer,
		ber(0x30, concat(derTime(t.from), derTime(t.until))), t.subject, t.publicKey, ber(0xa3, ber(0x30, concat(t.extensions...)))))
}

func constraints(pathLen int) []byte {
	body := []byte{0x01, 0x01, 0xff}
	if pathLen >= 0 {
		body = append(body, 0x02, 0x01, byte(pathLen))
	}
	return ext(19, true, ber(0x30, body))
}

func ca(subject, issuer, publicKey, issuerKey []byte, pathLen int) tbs {
	return tbs{serial: concat([]byte{0x11}, sha(publicKey)[:15]), issuer: issuer, subject: subject, from: now - 100*day, until: now + 1000*day, publicKey: publicKey,
		extensions: [][]byte{constraints(pathLen), ext(15, true, []byte{0x03, 0x02, 0x01, 0x06}), ext(14, false, ber(0x04, sha(publicKey)[:20])),
			ext(35, false, ber(0x30, ber(0x80, sha(issuerKey)[:20])))}}
}

func limits(domain string) []byte { return ber(0x30, ber(0xa0, ber(0x30, ber(0x82, []byte(domain))))) }

type pki struct {
	profile    Profile
	subjectKey *ecdsa.PrivateKey
}

const tests = "WorkFort Tests"

func issuerName(i int) []byte { return name(fmt.Sprintf("Synthetic Offline CA %d", i), tests) }

func p384() *ecdsa.PrivateKey { return get(ecdsa.GenerateKey(elliptic.P384(), rand.Reader)) }

// newPKI: issuers are the public points of the hardware keys' signing slots.
func newPKI(issuers ...[]byte) *pki {
	rootKey, subjectKey := p384(), p384()
	rootName, rootSPKI := name("Synthetic Root", tests), spki(get(rootKey.PublicKey.Bytes()))
	p := &pki{subjectKey: subjectKey, profile: Profile{Name: "synthetic-online-ca", Root: signDER(ca(rootName, rootName, rootSPKI, rootSPKI, 2).der(), rootKey),
		Subject: name("Synthetic Online CA", tests), SubjectPublicKey: spki(get(subjectKey.PublicKey.Bytes())), MaxValiditySecs: 14 * day,
		NameConstraints: limits("agents.test.invalid")}}
	for i, point := range issuers {
		p.profile.Issuers = append(p.profile.Issuers, signDER(ca(issuerName(i), rootName, spki(point), rootSPKI, 1).der(), rootKey))
	}
	return p
}

func (p *pki) csr(key *ecdsa.PrivateKey) []byte {
	return signDER(ber(0x30, concat([]byte{0x02, 0x01, 0x00}, p.profile.Subject, p.profile.SubjectPublicKey, []byte{0xa0, 0x00})), key)
}

func (p *pki) tbs(issuer int, issuerPoint []byte) tbs {
	t := ca(p.profile.Subject, issuerName(issuer), p.profile.SubjectPublicKey, spki(issuerPoint), 0)
	t.from, t.until = now-30, now-30+14*day
	t.extensions = append(t.extensions, ext(30, true, p.profile.NameConstraints))
	return t
}

func (p *pki) request(issuer int, key PIVKey) CertificateRequest {
	return CertificateRequest{Profile: p.profile.Name, Key: key, TBS: p.tbs(issuer, key.PublicKey).der(), CSR: p.csr(p.subjectKey)}
}

func (t tbs) with(change func(*tbs)) []byte {
	t.publicKey, t.extensions = slices.Clone(t.publicKey), slices.Clone(t.extensions)
	change(&t)
	return t.der()
}
