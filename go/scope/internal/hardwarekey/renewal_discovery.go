// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import (
	"bytes"
	"crypto/x509"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"golang.org/x/crypto/cryptobyte"
	tags "golang.org/x/crypto/cryptobyte/asn1"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// What a fort says about its renewal (workfort.common.v1.CertificateRenewalDescriptor) is
// no trust anchor. It counts only once everything here holds, which is checked before any
// sign-in for the renewal, any call to the issuer, and any PIN or touch. The pins then
// come from the verified certificates that are installed now, never from the issuer.

// SelectedFort is what the app knows about a fort without its descriptor.
type SelectedFort struct {
	// Address is the fort's Pylon.
	Address string
	// Name is what the fort calls itself.
	Name string
	// IdentityIssuer is who signs the user in to the fort.
	IdentityIssuer string
	// Roots are the roots that the system verified the fort's own connection with.
	Roots []*x509.Certificate
	// Trusted are the roots that the app trusts for all connections. nil: the system's.
	Trusted *x509.CertPool
}

// DiscoveredRenewal is a verified descriptor.
type DiscoveredRenewal struct {
	Issuer RenewalIssuer
	// Ends is when the current certificate of each profile ends, in Unix seconds.
	Ends []int64
	// Begins is when it begins. Only known right after the fort was asked.
	Begins []int64 `json:"-"`
}

// VerifyRenewalDescriptor checks the descriptor of a fort and derives the pins.
func VerifyRenewalDescriptor(d *wire.RenewalDescriptor, fort SelectedFort, now uint64) (*DiscoveredRenewal, error) {
	if err := checkDescriptorAddresses(d, fort); err != nil {
		return nil, err
	}
	i := RenewalIssuer{Fort: fort.Address, API: d.GetApi(), Issuer: d.GetIssuer(), Audience: d.GetAudience(), Scopes: d.GetScopes(),
		IdentityIssuer: d.GetIdentityIssuer(), ClientID: d.GetClientId(), RedirectURI: d.GetRedirectUri()}

	var root []byte
	var issuers []*certificate
	var issuerDERs [][]byte
	for _, k := range d.GetSigningKeys() {
		der := k.GetIssuerCertDer()
		issuer, err := readCertificate(der)
		if err != nil {
			return nil, err
		}
		above, err := trustedRoot(der, issuer, fort, now)
		if err != nil {
			return nil, err
		}
		if root == nil {
			root = above
		} else if !bytes.Equal(root, above) {
			return nil, Rejected("the signing keys aren't under the same root")
		}
		slot, err := strconv.ParseUint(k.GetSlot(), 16, 8)
		if err != nil {
			return nil, Rejected("a signing key has no valid slot")
		}
		i.Keys = append(i.Keys, RenewalKey{KeyID: k.GetKeyId(), Label: k.GetLabel(), Serial: k.GetSerial(), Slot: byte(slot), PublicKey: issuer.tbs.publicKey})
		issuers, issuerDERs = append(issuers, issuer), append(issuerDERs, der)
	}

	out := &DiscoveredRenewal{}
	for _, p := range d.GetProfiles() {
		current, err := readCertificate(p.GetCurrentCertDer())
		if err != nil {
			return nil, err
		}
		signed := func(issuer *certificate) bool {
			return bytes.Equal(issuer.tbs.subject, current.tbs.issuer) && current.verify(issuer) == nil
		}
		if !slices.ContainsFunc(issuers, signed) {
			return nil, Rejected("a current certificate wasn't signed by any of the Fort's signing keys")
		}
		profile, err := profileOf(p, current)
		if err != nil {
			return nil, err
		}
		profile.Issuers, profile.Root = issuerDERs, root
		i.Profiles = append(i.Profiles, profile)
		out.Ends = append(out.Ends, current.tbs.notAfter.Unix())
		out.Begins = append(out.Begins, current.tbs.notBefore.Unix())
	}
	if err := i.Check(); err != nil {
		return nil, err
	}
	out.Issuer = i
	return out, nil
}

// NotAfter is when the first of the current certificates ends, in Unix seconds.
func (d *DiscoveredRenewal) NotAfter() int64 { return slices.Min(d.Ends) }

func checkDescriptorAddresses(d *wire.RenewalDescriptor, fort SelectedFort) error {
	at, err := url.Parse(fort.Address)
	if err != nil || at.Host == "" {
		return Rejected("the Fort has no valid address")
	}
	names := []string{fort.Name, at.Host, strings.TrimRight(fort.Address, "/")}
	if d.GetFort() == "" || !slices.Contains(names, strings.TrimRight(d.GetFort(), "/")) {
		return Rejected("the renewal details are for another Fort")
	}
	if fort.IdentityIssuer == "" || strings.TrimRight(d.GetIdentityIssuer(), "/") != strings.TrimRight(fort.IdentityIssuer, "/") {
		return Rejected("the renewal uses a different sign-in than the Fort")
	}
	back, err := url.Parse(d.GetRedirectUri())
	if err != nil || back.Scheme != "http" || back.User != nil || back.Hostname() != "127.0.0.1" && back.Hostname() != "localhost" {
		return Rejected("the renewal's sign-in doesn't return to this computer")
	}
	if api, err := url.Parse(d.GetApi()); err != nil || api.Scheme != "https" && (api.Scheme != "http" || at.Scheme != "http") {
		return Rejected("the renewal server doesn't use https")
	}
	return nil
}

// trustedRoot is the root above a signing key's certificate. It is one that this computer
// trusts already: nothing that came with the descriptor can be it.
func trustedRoot(der []byte, issuer *certificate, fort SelectedFort, now uint64) ([]byte, error) {
	roots := slices.Clone(fort.Roots)
	if c, err := x509.ParseCertificate(der); err == nil {
		chains, err := c.Verify(x509.VerifyOptions{Roots: fort.Trusted, CurrentTime: time.Unix(int64(now), 0), KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageAny}})
		if err == nil {
			for _, chain := range chains {
				roots = append(roots, chain[len(chain)-1])
			}
		}
	}
	for _, r := range roots {
		if root, err := readCertificate(r.Raw); err == nil && !bytes.Equal(r.Raw, der) && checkCALink(issuer, root, now) == nil {
			return r.Raw, nil
		}
	}
	return nil, Rejected("a signing key isn't under a root that this computer trusts")
}

// profileOf is what a renewed certificate may be: all of it from the current one.
func profileOf(p *wire.RenewalProfileDescriptor, current *certificate) (Profile, error) {
	t := current.tbs
	if t.duplicate || t.unknownCritical {
		return Profile{}, Rejected("a current certificate has limits that WorkFort doesn't know")
	}
	for number, e := range t.extensions {
		switch number {
		case basicConstraints, keyUsage, nameConstraints, subjectKeyID, authorityKeyID:
			continue
		}
		// A renewed certificate can't have these, and would be allowed more without them.
		if e.critical || number == extendedKeyUsage || number == policyConstraints {
			return Profile{}, Rejected("a current certificate has limits that WorkFort doesn't know")
		}
	}
	length, ok := pathLen(t.extensions[basicConstraints].value)
	if !ok || !signsCertificates(t.extensions[keyUsage].value) {
		return Profile{}, Rejected("a current certificate isn't for a CA with a path limit")
	}
	validity := t.notAfter.Unix() - t.notBefore.Unix()
	if p.MaxValiditySecs != nil {
		validity = min(validity, p.GetMaxValiditySecs())
	}
	if validity <= 0 {
		return Profile{}, Rejected("a current certificate has no valid dates")
	}
	out := Profile{Name: p.GetName(), Subject: t.subject, SubjectPublicKey: t.publicKey, MaxValiditySecs: uint64(validity), PathLen: length}
	if limits, ok := t.extensions[nameConstraints]; ok {
		out.NameConstraints = limits.value
	}
	return out, nil
}

// pathLen reads the BasicConstraints of a CA that has a path length.
func pathLen(der []byte) (uint8, bool) {
	in := cryptobyte.String(der)
	var seq cryptobyte.String
	var ca bool
	var length uint64
	ok := in.ReadASN1(&seq, tags.SEQUENCE) && in.Empty() && seq.ReadASN1Boolean(&ca) && ca &&
		seq.ReadASN1Integer(&length) && seq.Empty() && length <= 0xff
	return uint8(length), ok
}

// RenewalDrift names what differs between the pins that the user confirmed and those of
// now, for people. Empty: nothing that allows more than before. A shorter validity or path
// isn't drift, as each renewal may shorten them.
func RenewalDrift(confirmed, now *RenewalIssuer) (changed []string) {
	add := func(differs bool, what string) {
		if differs {
			changed = append(changed, what)
		}
	}
	add(confirmed.API != now.API, "renewal server")
	add(confirmed.Issuer != now.Issuer, "issuer")
	add(confirmed.IdentityIssuer != now.IdentityIssuer || confirmed.ClientID != now.ClientID || confirmed.RedirectURI != now.RedirectURI ||
		confirmed.Audience != now.Audience || !slices.Equal(confirmed.Scopes, now.Scopes), "sign-in")
	add(!slices.EqualFunc(confirmed.Keys, now.Keys, func(a, b RenewalKey) bool {
		return a.KeyID == b.KeyID && a.Label == b.Label && a.Serial == b.Serial && a.Slot == b.Slot && bytes.Equal(a.PublicKey, b.PublicKey)
	}), "YubiKeys")
	same := len(confirmed.Profiles) == len(now.Profiles)
	sameChain := true
	for n := range min(len(confirmed.Profiles), len(now.Profiles)) {
		a, b := &confirmed.Profiles[n], &now.Profiles[n]
		sameChain = sameChain && bytes.Equal(a.Root, b.Root) && slices.EqualFunc(a.Issuers, b.Issuers, bytes.Equal)
		same = same && a.Name == b.Name && bytes.Equal(a.Subject, b.Subject) && bytes.Equal(a.SubjectPublicKey, b.SubjectPublicKey) &&
			(a.NameConstraints == nil) == (b.NameConstraints == nil) && bytes.Equal(a.NameConstraints, b.NameConstraints) &&
			b.PathLen <= a.PathLen && b.MaxValiditySecs <= a.MaxValiditySecs
	}
	add(!sameChain, "root or signing certificates")
	add(!same, "certificates to renew")
	return changed
}

// ReviewRenewal is what a person confirms before the first renewal of a fort, and again
// once something has changed.
func ReviewRenewal(name string, d *DiscoveredRenewal, key RenewalKey, changed []string) Review {
	i := &d.Issuer
	host := i.API
	if u, err := url.Parse(i.API); err == nil {
		host = u.Host
	}
	r := Review{Title: "Renew CA certificates", Agree: "Continue", Short: true, Lines: []Line{
		{Name: "Fort", Value: visible(name)},
		{Name: "Address", Value: visible(i.Fort)},
		{Name: "Renewal server", Value: visible(host)},
		{Name: "YubiKey", Value: visible(key.Label) + ", serial " + strconv.FormatUint(uint64(key.Serial), 10)},
	}}
	if len(changed) > 0 {
		r.Lines = append(r.Lines, Line{Name: "Changed", Value: strings.Join(changed, ", ")})
	}
	add := func(l Line) { r.Lines = append(r.Lines, l) }
	date := func(unix int64) string { return time.Unix(unix, 0).UTC().Format(time.RFC3339) }
	add(Line{Name: "Issuer", Value: visible(i.Issuer), Apart: true})
	if len(i.Profiles) > 0 {
		p := &i.Profiles[0] // all have the same root and issuers
		for n, der := range append([][]byte{p.Root}, p.Issuers...) {
			c, err := readCertificate(der)
			if err != nil {
				continue // checked before
			}
			what := "Signing certificate"
			if n == 0 {
				what = "Root certificate"
			}
			subject, _ := nameText(c.tbs.subject)
			add(Line{Name: what, Value: visible(subject), Apart: true})
			add(Line{Name: "Fingerprint", Value: fingerprint(der), Code: true})
			add(Line{Name: "Valid until", Value: date(c.tbs.notAfter.Unix())})
		}
	}
	for n, p := range i.Profiles {
		subject, _ := nameText(p.Subject)
		limits := "none"
		if p.NameConstraints != nil {
			limits, _ = nameLimits(p.NameConstraints)
		}
		add(Line{Name: "Certificate for", Value: visible(p.Name), Apart: true})
		add(Line{Name: "Subject", Value: visible(subject)})
		add(Line{Name: "Fingerprint", Value: fingerprint(p.SubjectPublicKey), Code: true})
		add(Line{Name: "May issue", Value: mayIssue(p.PathLen)})
		add(Line{Name: "Name limits", Value: visible(limits)})
		add(Line{Name: "Valid for", Value: "up to " + duration(p.MaxValiditySecs)})
		add(Line{Name: "Current one expires", Value: date(d.Ends[n])})
	}
	return r
}

func duration(secs uint64) string {
	const day = 24 * 60 * 60
	if secs == day {
		return "1 day"
	}
	if secs%day == 0 {
		return strconv.FormatUint(secs/day, 10) + " days"
	}
	return (time.Duration(secs) * time.Second).String()
}

func keyName(k RenewalKey) string {
	return visible(k.Label) + " (serial " + strconv.FormatUint(uint64(k.Serial), 10) + ")"
}

// WrongRenewalKey says which keys to plug in.
func WrongRenewalKey(keys []RenewalKey) string {
	var names []string
	for _, k := range keys {
		names = append(names, keyName(k))
	}
	return "Wrong YubiKey. Plug in " + strings.Join(names, " or ") + ", then try again."
}

// FindRenewalKey finds which of the keys is connected, by its serial number and the public
// key in its slot. It sends no PIN and asks for no touch. [ErrWrongKey]: none of them.
func FindRenewalKey(t APDUTransport, keys []RenewalKey) (RenewalKey, error) {
	c := card{t}
	if err := c.selectPIV(); err != nil {
		return RenewalKey{}, err
	}
	serial, err := c.serial()
	if err != nil {
		return RenewalKey{}, err
	}
	for _, k := range keys {
		if k.Serial != serial {
			continue
		}
		want, err := k.piv()
		if err != nil {
			return RenewalKey{}, err
		}
		slot, err := c.metadata(k.Slot)
		if err == ErrWrongKey {
			continue
		} else if err != nil {
			return RenewalKey{}, err
		}
		if slot.algorithm == byte(eccP384) && bytes.Equal(slot.publicKey, want.PublicKey) {
			return k, nil
		}
	}
	return RenewalKey{}, ErrWrongKey
}
