// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// RenewalIssuer is the app's own knowledge of who renews a fort's CA certificates, and
// what they have to be. It comes from the settings of the device, never from the fort or
// the issuer.
type RenewalIssuer struct {
	// Fort is the address of the fort that this belongs to.
	Fort string `json:"fort"`
	// API is the root of the issuer's API, Issuer the name of the certificate issuer.
	API    string `json:"api"`
	Issuer string `json:"issuer"`
	// Audience and Scopes are of the access token for the API, IdentityIssuer and ClientID
	// say who gives it to whom.
	Audience       string   `json:"audience"`
	Scopes         []string `json:"scopes"`
	IdentityIssuer string   `json:"identity_issuer"`
	ClientID       string   `json:"client_id"`
	RedirectURI    string   `json:"redirect_uri"`
	// Profiles are renewed together, Keys may sign them.
	Profiles []Profile    `json:"profiles"`
	Keys     []RenewalKey `json:"keys"`
}

// RenewalKey is a hardware key as both sides have it pinned.
type RenewalKey struct {
	KeyID  string `json:"key_id"`
	Label  string `json:"label"`
	Serial uint32 `json:"serial"`
	Slot   byte   `json:"slot"`
	// PublicKey is the DER of the SubjectPublicKeyInfo.
	PublicKey []byte `json:"public_key"`
}

func (k RenewalKey) piv() (PIVKey, error) {
	point, ok := p384Point(k.PublicKey)
	if !ok {
		return PIVKey{}, Rejected("a pinned key isn't a P-384 key")
	}
	key := PIVKey{Label: k.Label, Serial: k.Serial, Slot: k.Slot, PublicKey: point}
	return key, checkPIVKey(key, eccP384)
}

// signInScopes would make the token one for the sign-in, too.
var signInScopes = []string{"openid", "offline_access"}

// Check refuses settings that can't work or that would weaken the checks.
func (i *RenewalIssuer) Check() error {
	for _, address := range []string{i.Fort, i.API, i.IdentityIssuer} {
		// Plain http is up to whoever runs the fort.
		if u, err := url.Parse(address); err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || u.Scheme != "https" && u.Scheme != "http" {
			return Rejected("an address in the renewal settings isn't valid")
		}
	}
	switch {
	case i.Issuer == "":
		return Rejected(`"issuer" is missing`)
	case i.ClientID == "":
		return Rejected(`"client_id" is missing`)
	case i.Audience == "":
		return Rejected(`"audience" is missing`)
	case len(i.Scopes) == 0:
		return Rejected(`"scopes" is missing`)
	case len(i.Profiles) == 0:
		return Rejected(`"profiles" is missing`)
	case len(i.Keys) == 0:
		return Rejected(`"keys" is missing`)
	case i.Audience == i.ClientID:
		return Rejected("the renewal API has no audience of its own")
	case slices.ContainsFunc(i.Scopes, func(s string) bool {
		return slices.Contains(signInScopes, s) || s == "" || strings.ContainsAny(s, " \t\r\n")
	}):
		return Rejected("the renewal scopes aren't for the renewal API only")
	}
	names, ids := map[string]bool{}, map[string]bool{}
	for _, p := range i.Profiles {
		if p.Name == "" || names[p.Name] || len(p.Issuers) == 0 || p.MaxValiditySecs == 0 {
			return Rejected("a pinned profile isn't complete")
		}
		names[p.Name] = true
		if _, ok := p384Point(p.SubjectPublicKey); !ok {
			return Rejected("a pinned profile has no P-384 key")
		}
		for _, der := range append([][]byte{p.Root}, p.Issuers...) {
			if _, err := readCertificate(der); err != nil {
				return Rejected("a pinned certificate can't be read")
			}
		}
	}
	for _, k := range i.Keys {
		if k.KeyID == "" || ids[k.KeyID] {
			return Rejected("a pinned key has no name of its own")
		}
		ids[k.KeyID] = true
		if _, err := k.piv(); err != nil {
			return err
		}
	}
	return nil
}

// ReadRenewalIssuers reads the settings: a JSON list, one for each fort.
func ReadRenewalIssuers(text []byte) ([]RenewalIssuer, error) {
	d := json.NewDecoder(bytes.NewReader(text))
	d.DisallowUnknownFields() // a pin with a typing error must not go unnoticed
	var all []RenewalIssuer
	if err := d.Decode(&all); errors.As(err, new(*json.SyntaxError)) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, Rejected("it isn't valid JSON")
	} else if err != nil { // what the decoder says may quote the file
		return nil, Rejected("a field has an unknown name or a wrong value")
	}
	if _, err := d.Token(); err != io.EOF {
		return nil, Rejected("there is something after the list of issuers")
	}
	for i := range all {
		if err := all[i].Check(); err != nil {
			return nil, err
		}
	}
	return all, nil
}

// ReviewRenewalIssuers is what a person has to see before the app trusts these issuers:
// whose they are, the keys that may sign, and the keys that get a certificate. replaces:
// the app has other pins now, and all of them go.
func ReviewRenewalIssuers(title string, issuers []RenewalIssuer, replaces bool) Review {
	r := Review{Title: title, Intro: "WorkFort has no pins yet. These will be added."}
	if replaces {
		r.Intro = "These pins replace all the pins WorkFort uses now."
	}
	for n, i := range issuers {
		r.Lines = append(r.Lines, Line{Name: "Issuer", Value: visible(i.Issuer), Apart: n > 0}, Line{Name: "Fort", Value: visible(i.Fort)})
		for _, k := range i.Keys {
			r.Lines = append(r.Lines, Line{Name: "Hardware key", Value: visible(k.Label)}, Line{Name: "Fingerprint", Value: fingerprint(k.PublicKey), Code: true})
		}
		for _, p := range i.Profiles { // the same fingerprint as in the review of the certificate
			r.Lines = append(r.Lines, Line{Name: "Certificate for", Value: visible(p.Name)}, Line{Name: "Fingerprint", Value: fingerprint(p.SubjectPublicKey), Code: true})
		}
	}
	return r
}

// operator is the person of a token.
type operator struct {
	Issuer  string `json:"identity_issuer"`
	Subject string `json:"subject"`
}

// renewalToken is an access token for the renewal API. It never leaves the native code.
type renewalToken struct {
	bearer   string
	operator operator
	expires  uint64
	accepted bool // by the issuer, at least once
}

// readToken accepts only an access token for this API. The provider's signature is
// for the API to check: here it matters that no other token is sent there.
func (i *RenewalIssuer) readToken(token string, now uint64) (renewalToken, error) {
	other := Rejected("the sign-in gave no token for the renewal API only")
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return renewalToken{}, other
	}
	var header struct {
		Type string `json:"typ"`
	}
	var claims struct {
		Issuer   string          `json:"iss"`
		Subject  string          `json:"sub"`
		Audience json.RawMessage `json:"aud"`
		Scope    string          `json:"scope"`
		ClientID string          `json:"client_id"`
		Expires  float64         `json:"exp"`
	}
	for n, into := range []any{&header, &claims} {
		raw, err := base64.RawURLEncoding.DecodeString(parts[n])
		if err != nil || json.Unmarshal(raw, into) != nil {
			return renewalToken{}, other
		}
	}
	var audience []string
	if json.Unmarshal(claims.Audience, &audience) != nil {
		audience = make([]string, 1)
		if json.Unmarshal(claims.Audience, &audience[0]) != nil {
			return renewalToken{}, other
		}
	}
	scopes := strings.Fields(claims.Scope)
	missing := func(s string) bool { return !slices.Contains(scopes, s) }
	kind := strings.TrimPrefix(strings.ToLower(header.Type), "application/")
	if kind != "at+jwt" || !slices.Equal(audience, []string{i.Audience}) || slices.ContainsFunc(i.Scopes, missing) || slices.Contains(scopes, "openid") ||
		claims.Subject == "" || strings.TrimRight(claims.Issuer, "/") != strings.TrimRight(i.IdentityIssuer, "/") ||
		claims.ClientID != "" && claims.ClientID != i.ClientID || claims.Expires <= float64(now) {
		return renewalToken{}, other
	}
	return renewalToken{bearer: token, operator: operator{claims.Issuer, claims.Subject}, expires: uint64(claims.Expires)}, nil
}

// refusal is the issuer's answer to a call that it refused. The code is 0 for 401, and for
// an answer without a readable one.
type refusal struct {
	status int
	code   wire.RenewalErrorCode
}

func (r refusal) Error() string { return r.known().Error() }

// signIn: it was the sign-in that was refused. A 403 with a code says more than that.
func (r refusal) signIn() bool {
	return r.status == http.StatusUnauthorized || r.status == http.StatusForbidden && r.code == 0
}

func (r refusal) known() Error {
	if r.signIn() {
		return Rejected("the issuer refused the sign-in")
	}
	if r.code == 0 && r.status/100 != 4 {
		return Service("the issuer isn't available")
	}
	switch r.code {
	case wire.RenewalPermissionDenied:
		return Rejected("you may not renew these certificates")
	case wire.RenewalInProgress:
		return Rejected("another renewal isn't finished yet")
	case wire.RenewalNotFound, wire.RenewalExpired, wire.RenewalAborted, wire.RenewalSuperseded, wire.RenewalGenerationMismatch:
		return Stale("the issuer doesn't accept this renewal any more")
	case wire.RenewalUnavailable:
		return Service("the issuer isn't available")
	}
	return Rejected("the issuer didn't accept it")
}

// send makes one call. An answer that isn't certain is an [Error] of the service.
func (r *Renewal) send(ctx context.Context, bearer, method, path string, body []byte, out wire.Message) error {
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(r.issuer.API, "/")+"/v1/certificate-renewals"+path, bytes.NewReader(body))
	if err != nil {
		return Service("the issuer's address isn't valid")
	}
	req.Header.Set("Authorization", "Bearer "+bearer)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := r.http.Do(req)
	if err != nil {
		return Service("connection lost")
	}
	defer resp.Body.Close()
	const most = 1 << 20
	answer, err := io.ReadAll(io.LimitReader(resp.Body, most+1))
	if err != nil || len(answer) > most {
		return Service("connection lost")
	}
	if resp.StatusCode/100 != 2 {
		var e wire.RenewalError
		if resp.StatusCode == http.StatusUnauthorized || wire.DecodeStrict(answer, &e) != nil {
			return refusal{status: resp.StatusCode}
		}
		return refusal{resp.StatusCode, e.GetCode()}
	}
	if wire.DecodeStrict(answer, out) != nil {
		return Service("its answer can't be read")
	}
	return nil
}

func sha256Text(b []byte) string {
	sum := sha256.Sum256(b)
	return "sha256:" + hex.EncodeToString(sum[:])
}

const digestVersion = "v1:sha256:"

// entryDigest is as certificate_renewal.proto documents it.
func entryDigest(o *wire.RenewalOperation, e *wire.RenewalEntry) string {
	var b bytes.Buffer
	for _, field := range []string{
		"workfort.issuer.certificate-renewal-entry.v1", o.GetOperationId(), o.GetIssuer(), strconv.FormatInt(o.GetGeneration(), 10),
		o.GetOperator().GetIdentityIssuer(), o.GetOperator().GetSubject(),
		strconv.FormatInt(o.GetIssuedAt().GetSeconds(), 10), strconv.FormatInt(o.GetExpiresAt().GetSeconds(), 10),
		e.GetEntryId(), e.GetProfile(), e.GetExpectedKey().GetKeyId(), e.GetExpectedKey().GetPublicKeyFingerprint(),
		string(e.GetCsrDer()), string(e.GetTbsDer()), e.GetExpectedPriorVersion(),
	} {
		b.WriteString(strconv.Itoa(len(field)) + ":" + field + "\n")
	}
	return "v1:" + sha256Text(b.Bytes())
}

// request is an entry with the key that is pinned for it. Nothing about the key or the
// profile is taken from the entry but their names.
func (i *RenewalIssuer) request(e *wire.RenewalEntry) (CertificateRequest, *Profile, error) {
	k := slices.IndexFunc(i.Keys, func(k RenewalKey) bool { return k.KeyID == e.GetExpectedKey().GetKeyId() })
	if k < 0 || sha256Text(i.Keys[k].PublicKey) != e.GetExpectedKey().GetPublicKeyFingerprint() {
		return CertificateRequest{}, nil, Rejected("the key that has to sign isn't a pinned one")
	}
	p := slices.IndexFunc(i.Profiles, func(p Profile) bool { return p.Name == e.GetProfile() })
	if p < 0 {
		return CertificateRequest{}, nil, Rejected("no pinned profile fits this certificate")
	}
	key, err := i.Keys[k].piv()
	if err != nil {
		return CertificateRequest{}, nil, err
	}
	return CertificateRequest{Profile: e.GetProfile(), Key: key, CSR: e.GetCsrDer(), TBS: e.GetTbsDer()}, &i.Profiles[p], nil
}

// checkOperation checks what an answer says about the operation, but not yet the
// certificates.
func (i *RenewalIssuer) checkOperation(s *wire.RenewalStatus, who operator) error {
	o := s.GetOperation()
	if _, err := ParseRequestID(o.GetOperationId()); err != nil {
		return Rejected("the renewal has no valid ID")
	}
	switch {
	case o.GetIssuer() != i.Issuer || o.GetGeneration() < 1:
		return Rejected("the renewal is of another issuer")
	case o.GetOperator().GetIdentityIssuer() != who.Issuer || o.GetOperator().GetSubject() != who.Subject:
		return Rejected("the renewal is someone else's")
	case o.GetIssuedAt().GetSeconds() <= 0 || o.GetExpiresAt().GetSeconds() <= o.GetIssuedAt().GetSeconds() ||
		o.GetIssuedAt().GetNanos() != 0 || o.GetExpiresAt().GetNanos() != 0:
		return Rejected("the renewal's dates aren't valid")
	case len(o.GetEntries()) != len(i.Profiles) || len(s.GetEntries()) != len(o.GetEntries()):
		return Rejected("the renewal isn't for exactly the pinned profiles")
	}
	ids, profiles := map[string]bool{}, map[string]bool{}
	for n, e := range o.GetEntries() {
		st := s.GetEntries()[n]
		if e.GetEntryId() == "" || ids[e.GetEntryId()] || profiles[e.GetProfile()] ||
			!slices.ContainsFunc(i.Profiles, func(p Profile) bool { return p.Name == e.GetProfile() }) {
			return Rejected("the renewal isn't for exactly the pinned profiles")
		}
		ids[e.GetEntryId()], profiles[e.GetProfile()] = true, true
		if e.GetEntryDigest() != entryDigest(o, e) || st.GetEntryId() != e.GetEntryId() || st.GetEntryDigest() != e.GetEntryDigest() {
			return Rejected("an entry of the renewal has a wrong digest")
		}
	}
	return nil
}
