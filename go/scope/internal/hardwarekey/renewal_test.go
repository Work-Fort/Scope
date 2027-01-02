// SPDX-License-Identifier: Apache-2.0

package hardwarekey_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	. "github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey/screen"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

const (
	renewalAudience = "https://renewal.test.invalid"
	renewalScope    = "certificates:renew"
	renewalClient   = "synthetic-client"
	renewalOperator = "synthetic-operator"
	identityIssuer  = "https://id.test.invalid"
)

func jwt(kind string, claims map[string]any) string {
	part := func(v any) string { return base64.RawURLEncoding.EncodeToString(get(json.Marshal(v))) }
	return part(map[string]any{"alg": "none", "typ": kind}) + "." + part(claims) + ".c2ln"
}

func renewalClaims() map[string]any {
	return map[string]any{"iss": identityIssuer, "sub": renewalOperator, "aud": []string{renewalAudience}, "scope": renewalScope,
		"client_id": renewalClient, "exp": now + 3600, "jti": rand16()}
}

func rand16() string { return hex.EncodeToString(random(8)) }

func print256(b []byte) string { return "sha256:" + hex.EncodeToString(sha(b)) }

// digestOf writes the canonical form on its own, not with the package's code.
func digestOf(o *wire.RenewalOperation, e *wire.RenewalEntry) string {
	h := sha256.New()
	for _, v := range []string{"workfort.issuer.certificate-renewal-entry.v1", o.OperationId, o.Issuer, strconv.FormatInt(o.Generation, 10),
		o.Operator.IdentityIssuer, o.Operator.Subject, strconv.FormatInt(o.IssuedAt.Seconds, 10), strconv.FormatInt(o.ExpiresAt.Seconds, 10),
		e.EntryId, e.Profile, e.ExpectedKey.KeyId, e.ExpectedKey.PublicKeyFingerprint, string(e.CsrDer), string(e.TbsDer), e.ExpectedPriorVersion} {
		fmt.Fprintf(h, "%d:%s\n", len(v), v)
	}
	return "v1:sha256:" + hex.EncodeToString(h.Sum(nil))
}

// The examples are entry_digests of contract-tests/certificate_renewals.json in
// Work-Fort/Proto. That the package agrees with digestOf is part of every test below.
func TestRenewalDigestsAreThoseOfTheContract(t *testing.T) {
	t.Parallel()
	var examples []struct {
		Operation json.RawMessage
		EntryID   string `json:"entry_id"`
		Digest    string
	}
	check(json.Unmarshal(get(os.ReadFile("testdata/renewal_digests.json")), &examples))
	if len(examples) < 3 {
		t.Fatalf("%d examples", len(examples))
	}
	for _, x := range examples {
		var o wire.RenewalOperation
		check(wire.DecodeStrict(x.Operation, &o))
		at := slices.IndexFunc(o.Entries, func(e *wire.RenewalEntry) bool { return e.EntryId == x.EntryID })
		if got := digestOf(&o, o.Entries[at]); got != x.Digest {
			t.Errorf("%s: %s, want %s", x.EntryID, got, x.Digest)
		}
	}
}

// issuer is a renewal issuer over HTTP, with the rules of certificate_renewal.proto that
// matter to a client.
type issuer struct {
	*httptest.Server
	b  *renewalBench
	mu sync.Mutex

	generation int64
	byKey      map[string]*wire.RenewalStatus
	status     *wire.RenewalStatus
	staged     [][]byte
	calls      []string
	tokens     []string

	// lose: the call takes effect, but its answer doesn't arrive.
	lose map[string]bool
	// installs: how many certificates an install attempt puts to use.
	installs int
	// unused: the certificates are uploaded, but the CAs don't use them yet.
	unused bool
	// waiting: the install error of a certificate that is uploaded but unused.
	waiting wire.RenewalErrorCode
	refuse  int // the next calls, with 401
	// answer, if set, is the one to every call.
	answer http.HandlerFunc
	change func(*wire.RenewalOperation)
}

func (s *issuer) operation(key string) {
	s.generation++
	b := s.b
	o := &wire.RenewalOperation{OperationId: fmt.Sprintf("ren_%d", s.generation), Issuer: "synthetic-issuer", Generation: s.generation,
		Operator: &wire.RenewalOperator{IdentityIssuer: identityIssuer, Subject: renewalOperator},
		IssuedAt: wire.At(time.Unix(int64(b.now)-10, 0)), ExpiresAt: wire.At(time.Unix(int64(b.now)+900, 0))}
	st := &wire.RenewalStatus{Operation: o, State: wire.RenewalPending}
	for i, p := range b.pkis {
		point := b.piv.signPoint()
		o.Entries = append(o.Entries, &wire.RenewalEntry{EntryId: fmt.Sprintf("ent_%d", i), Profile: p.profile.Name,
			ExpectedKey: &wire.RenewalKey{KeyId: "key-1", PublicKeyFingerprint: print256(spki(point))},
			CsrDer:      p.csr(p.subjectKey), TbsDer: p.tbs(0, point).der(), ExpectedPriorVersion: "v1"})
	}
	if s.change != nil {
		s.change(o)
	}
	for _, e := range o.Entries {
		if e.EntryDigest == "" {
			e.EntryDigest = digestOf(o, e)
		}
		st.Entries = append(st.Entries, &wire.RenewalEntryStatus{EntryId: e.EntryId, EntryDigest: e.EntryDigest})
	}
	s.status, s.staged, s.byKey[key] = st, nil, st
}

func (s *issuer) install() {
	n := 0
	for i, e := range s.status.Entries {
		fp := print256(s.staged[i])
		e.Signed, e.Staged, e.StagedCertificateFingerprint = true, true, fp
		if i < s.installs {
			e.Uploaded, e.Activated, e.InstalledVersion, e.InstallError = true, true, "v2", 0
			e.ObservedCertificateFingerprints = []string{fp}
			n++
		} else {
			e.InstallError = wire.RenewalUploadFailed
		}
	}
	if s.unused {
		for i, e := range s.status.Entries {
			e.Activated, e.ObservedCertificateFingerprints = false, nil
			if i < s.installs {
				e.InstallError = s.waiting
			}
		}
	}
	switch n {
	case 0:
		s.status.State = wire.RenewalStaged
	case len(s.status.Entries):
		s.status.State = wire.RenewalCompleted
		if s.unused {
			s.status.State = wire.RenewalPartialInstall
		}
	default:
		s.status.State = wire.RenewalPartialInstall
	}
}

func (s *issuer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	path := strings.TrimPrefix(r.URL.Path, "/v1/certificate-renewals")
	name := "status"
	if r.Method == http.MethodPost {
		name = "prepare"
		if path != "" {
			name = path[strings.LastIndex(path, "/")+1:]
		}
	}
	s.calls, s.tokens = append(s.calls, name), append(s.tokens, strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
	fail := func(status int, code wire.RenewalErrorCode) {
		w.WriteHeader(status)
		w.Write(get(wire.Encode(&wire.RenewalError{Code: code})))
	}
	if s.refuse > 0 {
		s.refuse--
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if s.answer != nil {
		s.answer(w, r)
		return
	}
	body := get(io.ReadAll(r.Body))
	if name != "prepare" && !strings.HasPrefix(path, "/"+s.status.GetOperation().GetOperationId()) {
		fail(404, wire.RenewalNotFound)
		return
	}
	var out wire.Message
	switch name {
	case "prepare":
		var in wire.PrepareRenewalRequest
		check(wire.DecodeStrict(body, &in))
		if s.byKey[in.IdempotencyKey] == nil {
			if s.status != nil && s.status.State < wire.RenewalCompleted {
				fail(409, wire.RenewalInProgress)
				return
			}
			s.operation(in.IdempotencyKey)
		}
		out = &wire.PrepareRenewalResponse{Status: s.byKey[in.IdempotencyKey]}
	case "status":
		out = &wire.GetRenewalStatusResponse{Status: s.status}
	case "complete":
		var in wire.CompleteRenewalRequest
		check(wire.DecodeStrict(body, &in))
		var ders [][]byte
		for i, e := range in.Entries {
			if e.EntryDigest != s.status.Entries[i].EntryDigest {
				fail(422, wire.RenewalInvalidRequest)
				return
			}
			ders = append(ders, e.CertificateDer)
		}
		switch {
		case in.Generation != s.status.Operation.Generation || len(ders) != len(s.status.Entries):
			fail(409, wire.RenewalGenerationMismatch)
			return
		case s.staged == nil && s.b.now >= uint64(s.status.Operation.ExpiresAt.Seconds):
			fail(409, wire.RenewalExpired)
			return
		case s.staged == nil:
			s.staged = ders
			s.install()
		case !slices.EqualFunc(s.staged, ders, bytes.Equal):
			s.b.t.Error("other certificates than the staged ones")
		}
		out = &wire.CompleteRenewalResponse{Status: s.status}
	case "retry-install":
		s.install()
		out = &wire.RetryRenewalInstallResponse{Status: s.status}
	}
	if s.lose[name] {
		delete(s.lose, name)
		panic(http.ErrAbortHandler)
	}
	w.Write(get(wire.Encode(out)))
}

func (s *issuer) count(name string) (n int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range s.calls {
		if c == name {
			n++
		}
	}
	return n
}

type renewalBench struct {
	t        *testing.T
	piv      *virtualPIV
	pkis     []*pki
	issuer   *issuer
	settings RenewalIssuer
	now      uint64
	folder   string
	token    func() string
	signIns  int
	between  atomic.Pointer[between]
	*Renewal
}

// between is a connection that goes wrong.
type between func(api http.Handler, w http.ResponseWriter, r *http.Request)

func (b *renewalBench) route(f between) { b.between.Store(&f) }

func newRenewalBench(t *testing.T) *renewalBench {
	b := &renewalBench{t: t, piv: newVirtualPIV(1001), now: now, folder: t.TempDir(), token: func() string { return jwt("at+jwt", renewalClaims()) }}
	for _, name := range []string{"online", "agent"} {
		p := newPKI(b.piv.signPoint())
		p.profile.Name = name
		b.pkis = append(b.pkis, p)
	}
	b.issuer = &issuer{b: b, byKey: map[string]*wire.RenewalStatus{}, lose: map[string]bool{}, installs: 2}
	b.issuer.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if between := b.between.Load(); between != nil && *between != nil {
			(*between)(b.issuer, w, r)
			return
		}
		b.issuer.ServeHTTP(w, r)
	}))
	t.Cleanup(b.issuer.Close)
	b.settings = RenewalIssuer{Fort: "https://fort.test.invalid", API: b.issuer.URL, Issuer: "synthetic-issuer", Audience: renewalAudience,
		Scopes: []string{renewalScope}, IdentityIssuer: identityIssuer, ClientID: renewalClient, RedirectURI: "http://127.0.0.1:1/callback",
		Profiles: []Profile{b.pkis[0].profile, b.pkis[1].profile},
		Keys:     []RenewalKey{{KeyID: "key-1", Label: "Key one", Serial: 1001, Slot: signSlot, PublicKey: spki(b.piv.signPoint())}}}
	b.restart()
	return b
}

// restart: the app was killed and started again.
func (b *renewalBench) restart() {
	b.t.Helper()
	journal := get(OpenFileJournal(b.folder))
	b.Renewal = get(NewRenewal(b.t.Context(), RenewalOptions{Issuer: b.settings, Journal: journal, Clock: func() uint64 { return b.now },
		Token: func(context.Context) (string, error) { b.signIns++; return b.token(), nil }, FollowEvery: time.Millisecond}))
}

func (b *renewalBench) want(got error, want any) {
	b.t.Helper()
	(&bench{t: b.t}).want(got, want)
}

// entry goes on to the next certificate to sign.
func (b *renewalBench) entry() RequestID {
	b.t.Helper()
	id, done, err := b.Next(b.t.Context())
	if err != nil || done {
		b.t.Fatalf("no entry to sign: %v, %v", done, err)
	}
	return id
}

func (b *renewalBench) signWith(code string, piv *virtualPIV) error {
	b.t.Helper()
	id := b.entry()
	p, err := b.Ceremony().Prepare(id, 0)
	if err != nil {
		return err
	}
	piv.cancel = &Cancel{}
	return b.Ceremony().Execute(p, p.Consent(), Key{PIV: piv}, pin(code), piv.cancel)
}

func (b *renewalBench) sign() {
	b.t.Helper()
	b.want(b.signWith(thePIN, b.piv), nil)
}

func (b *renewalBench) finish(want any) {
	b.t.Helper()
	id, done, err := b.Next(b.t.Context())
	b.want(err, want)
	if want == nil && !done {
		b.t.Fatalf("not done, but %s is to be signed", id)
	}
}

func (b *renewalBench) word(want Status) {
	b.t.Helper()
	if got := b.Renewal.Status(); got != want {
		b.t.Fatalf("status %q, want %q", got, want)
	}
}

func (b *renewalBench) uses(n int) {
	b.t.Helper()
	if b.piv.keyUses != n {
		b.t.Fatalf("the key signed %d times, want %d", b.piv.keyUses, n)
	}
}

func TestRenewalOfTwoCertificates(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	b.word(StatusNone)
	id := b.entry()
	r := get(b.Ceremony().Prepare(id, 0)).Review()
	if text := fmt.Sprint(r.Lines); !strings.Contains(text, "synthetic-issuer") || !strings.Contains(text, "online") {
		t.Errorf("the review shows %s", text)
	}
	b.sign()
	b.word(StatusPending) // one signature isn't a completed renewal
	if b.issuer.count("complete") != 0 {
		t.Error("delivered before all were signed")
	}
	b.sign()
	b.uses(2)
	b.finish(nil)
	b.word(StatusCompleted)
	if b.issuer.count("complete") != 1 || b.issuer.count("prepare") != 1 || b.issuer.status.State != wire.RenewalCompleted || b.signIns != 1 {
		t.Errorf("calls %q, %d sign-ins", b.issuer.calls, b.signIns)
	}
	b.restart()
	b.word(StatusCompleted)
	// The next one is new, with a consent of its own.
	if next := b.entry(); next == id || b.issuer.count("prepare") != 2 {
		t.Error("the same renewal again")
	}
	b.uses(2)
}

func TestRenewalFilesAreForTheUserOnly(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	b.sign()
	files := get(os.ReadDir(b.folder))
	for _, f := range files {
		// Windows has no such modes: it reports 0666 for every writable file.
		if mode := get(f.Info()).Mode().Perm(); runtime.GOOS != "windows" && mode&0o077 != 0 {
			t.Errorf("%s has mode %o", f.Name(), mode)
		}
		text := get(os.ReadFile(filepath.Join(b.folder, f.Name())))
		if strings.Contains(string(text), "eyJ") || strings.Contains(f.Name(), ".tmp") {
			t.Errorf("%s has a token, or is left over", f.Name())
		}
	}
}

func TestRenewalCutOffAfterTheFirstTouch(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	b.piv.touch = removed
	b.want(b.signWith(thePIN, b.piv), ErrOutcomeUnknown)
	b.uses(1)
	b.piv.touch = given
	for range 2 { // now, and after a restart
		b.finish(ErrOutcomeUnknown)
		b.word("outcome_unknown")
		b.restart()
		b.word("outcome_unknown")
	}
	b.uses(1)
	// Once the issuer has ended it, the person can start a new one.
	b.issuer.status.State = wire.RenewalClosed
	b.issuer.status.CloseReason = wire.RenewalClosedExpired
	b.finish("stale")
	b.uses(1)
	b.sign()
	b.sign()
	b.finish(nil)
	b.uses(3)
}

// The certificate can't be saved, so nothing says that the key has signed it.
func TestRenewalWithoutRoomForTheCertificate(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	p := get(b.Ceremony().Prepare(b.entry(), 0))
	records := get(filepath.Glob(filepath.Join(b.folder, "*.renewal.json")))
	before := get(os.ReadFile(records[0]))
	check(os.Remove(records[0]))
	check(os.Mkdir(records[0], 0o700)) // can't be replaced by a file
	b.want(b.Ceremony().Execute(p, p.Consent(), Key{PIV: b.piv}, pin(thePIN), &Cancel{}), ErrOutcomeUnknown)
	check(os.Remove(records[0]))
	check(os.WriteFile(records[0], before, 0o600))
	b.restart()
	b.finish(ErrOutcomeUnknown)
	b.uses(1)
}

func TestRenewalCutOffAfterTheFirstCertificate(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	first := b.entry()
	b.sign()
	reads := b.issuer.count("status")
	b.restart()
	b.word(StatusPending)
	if second := b.entry(); second == first || b.issuer.count("status") == reads {
		t.Error("the first one again, or the issuer wasn't asked")
	}
	b.sign()
	b.finish(nil)
	b.uses(2)
	if b.issuer.count("prepare") != 1 || b.issuer.count("complete") != 1 {
		t.Errorf("calls %q", b.issuer.calls)
	}
}

func TestRenewalChecksThePinsAgainWhenItGoesOn(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	b.sign()
	b.settings.Profiles[0].MaxValiditySecs = day
	b.restart()
	b.finish("rejected")
	b.uses(1)
}

func TestRenewalWithALostAnswer(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	b.issuer.lose["prepare"] = true
	b.finish("service")
	b.restart()
	b.sign() // the same operation, by its idempotency key
	if b.issuer.generation != 1 {
		t.Error("a second operation")
	}
	b.sign()
	b.issuer.lose["complete"] = true
	b.finish(nil) // the status says that they arrived
	b.uses(2)
	if n := b.issuer.count("complete"); n != 1 {
		t.Errorf("completed %d times", n)
	}
}

func TestRenewalCutOffWhileDelivering(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	b.sign()
	b.sign()
	b.route(func(api http.Handler, w http.ResponseWriter, r *http.Request) {
		if b.issuer.count("complete") > 0 {
			panic(http.ErrAbortHandler)
		}
		b.issuer.mu.Lock()
		b.issuer.lose["complete"] = true
		b.issuer.mu.Unlock()
		api.ServeHTTP(w, r)
	})
	b.finish("service")
	b.route(nil)
	b.restart()
	b.finish(nil)
	b.uses(2)
	if n := b.issuer.count("complete"); n != 1 {
		t.Errorf("completed %d times", n)
	}
}

func TestRenewalThatNeverArrivedIsSentAgain(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	b.sign()
	b.sign()
	b.route(func(api http.Handler, w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/complete") {
			panic(http.ErrAbortHandler)
		}
		api.ServeHTTP(w, r)
	})
	b.finish("service")
	b.word("service")
	b.route(nil)
	b.restart()
	b.finish(nil)
	b.uses(2)
}

func TestRenewalInstalledInPart(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	b.issuer.installs = 1
	b.sign()
	b.sign()
	b.finish(ErrPartialInstall)
	b.word(StatusPartialInstall)
	b.restart()
	b.word(StatusPartialInstall)
	b.finish(ErrPartialInstall)
	b.now += 2000 // the consent to sign has ended, but what is staged still counts
	b.issuer.installs = 2
	b.restart()
	b.finish(nil)
	b.word(StatusCompleted)
	b.uses(2)
	if b.issuer.count("complete") < 2 || b.issuer.count("retry-install") != 2 || b.issuer.count("prepare") != 1 {
		t.Errorf("calls %q", b.issuer.calls)
	}
}

func TestRenewalNotInstalledYet(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	b.issuer.installs = 0
	b.sign()
	b.sign()
	b.finish(ErrInstalling)
	b.word(StatusInstalling)
	b.issuer.installs = 2
	b.finish(nil)
	b.uses(2)
}

// Until the CAs have picked up what is uploaded, nothing is wrong and nothing is sent again.
func TestRenewalUploadedButNotInUseYet(t *testing.T) {
	t.Parallel()
	for name, waiting := range map[string]wire.RenewalErrorCode{
		"without an error": 0,
		"not observed yet": wire.RenewalActivationNotObserved, // what the live issuer reports
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newRenewalBench(t)
			b.issuer.unused, b.issuer.waiting = true, waiting
			b.sign()
			b.sign()
			const calm = "Certificates uploaded. Installing on the CAs can take up to 10 minutes."
			for range 2 {
				b.finish(ErrUploaded)
				if got := ErrUploaded.Error(); got != calm {
					t.Errorf("says %q", got)
				}
				b.word(StatusInstalling)
				b.restart()
				b.word(StatusInstalling)
			}
			if b.issuer.count("complete") != 1 || b.issuer.count("retry-install") != 0 {
				t.Errorf("calls %q", b.issuer.calls)
			}
			b.issuer.unused = false
			b.issuer.install()
			b.finish(nil)
			b.word(StatusCompleted)
			b.uses(2)
		})
	}
}

// One certificate that isn't uploaded, or has an error, is a failure that is tried again.
func TestRenewalNotUploadedInFull(t *testing.T) {
	t.Parallel()
	for name, breaks := range map[string]func(*wire.RenewalEntryStatus){
		"not uploaded":       func(e *wire.RenewalEntryStatus) { e.Uploaded = false },
		"uploaded, an error": func(e *wire.RenewalEntryStatus) { e.InstallError = wire.RenewalUnavailable },
		"the upload failed":  func(e *wire.RenewalEntryStatus) { e.InstallError = wire.RenewalUploadFailed },
		"not uploaded, unobserved": func(e *wire.RenewalEntryStatus) {
			e.Uploaded, e.InstallError = false, wire.RenewalActivationNotObserved
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			b := newRenewalBench(t)
			b.issuer.unused = true
			b.sign()
			b.sign()
			b.finish(ErrUploaded)
			breaks(b.issuer.status.Entries[1])
			// Found on resuming: the install is started again, which repairs it.
			b.finish(ErrUploaded)
			if n := b.issuer.count("retry-install"); n != 1 {
				t.Errorf("%d retries", n)
			}
			// Still so after the retry.
			b.issuer.installs = 1
			breaks(b.issuer.status.Entries[1])
			b.finish(ErrPartialInstall)
			b.word(StatusPartialInstall)
			if got := ErrPartialInstall.Error(); got != "Not all certificates are in use yet." {
				t.Errorf("says %q", got)
			}
			if n := b.issuer.count("retry-install"); n != 2 {
				t.Errorf("%d retries", n)
			}
			b.uses(2)
		})
	}
}

func TestRenewalWithAnotherStagedCertificate(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	b.issuer.installs = 1
	b.sign()
	b.sign()
	b.finish(ErrPartialInstall)
	b.issuer.status.Entries[0].StagedCertificateFingerprint = print256([]byte("other"))
	b.finish("rejected")
}

func TestRenewalWithAWrongPINOrKey(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	b.want(b.signWith("000000", b.piv), WrongPIN(PIVPIN, 2))
	if b.piv.pinsSeen != 1 {
		t.Errorf("%d PINs sent", b.piv.pinsSeen)
	}
	b.word("wrong_pin")
	other := newVirtualPIV(1002)
	b.want(b.signWith(thePIN, other), ErrWrongKey)
	if other.pinsSeen != 0 || other.keyUses != 0 {
		t.Error("another key was used")
	}
	b.uses(0)
	b.sign()
}

func TestRenewalThatExpiredIsNotSigned(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	id := b.entry()
	p := get(b.Ceremony().Prepare(id, 0))
	b.now += 901
	b.want(b.Ceremony().Execute(p, p.Consent(), Key{PIV: b.piv}, pin(thePIN), &Cancel{}), "stale")
	if b.piv.pinsSeen != 0 {
		t.Error("the PIN was sent")
	}
	b.uses(0)
}

func TestRenewalThatChangesIsRefused(t *testing.T) {
	t.Parallel()
	for name, change := range map[string]func(*wire.RenewalOperation){
		"generation": func(o *wire.RenewalOperation) {
			o.Generation++
			for _, e := range o.Entries {
				e.EntryDigest = digestOf(o, e)
			}
		},
		"digest": func(o *wire.RenewalOperation) { o.Entries[1].EntryDigest = "v1:sha256:" + strings.Repeat("0", 64) },
		"bytes":  func(o *wire.RenewalOperation) { o.Entries[1].ExpectedPriorVersion = "v9" },
	} {
		t.Run(name, func(t *testing.T) {
			b := newRenewalBench(t)
			p := get(b.Ceremony().Prepare(b.entry(), 0))
			b.issuer.mu.Lock()
			change(b.issuer.status.Operation)
			for i, e := range b.issuer.status.Operation.Entries {
				b.issuer.status.Entries[i].EntryDigest = e.EntryDigest
			}
			b.issuer.mu.Unlock()
			if b.Ceremony().Execute(p, p.Consent(), Key{PIV: b.piv}, pin(thePIN), &Cancel{}) == nil {
				t.Error("signed")
			}
			if _, _, err := b.Next(t.Context()); err == nil {
				t.Error("it goes on")
			}
			if b.piv.pinsSeen != 0 || b.piv.keyUses != 0 {
				t.Error("the key was asked")
			}
		})
	}
}

// What the issuer prepares is no reason to trust it. Nothing is shown if any part of it is
// wrong, not even the part that is right.
func TestRenewalOutsideThePinsIsNotShown(t *testing.T) {
	t.Parallel()
	stranger := newVirtualPIV(1001)
	for name, change := range map[string]func(*renewalBench, *wire.RenewalOperation){
		"another key": func(_ *renewalBench, o *wire.RenewalOperation) {
			o.Entries[1].ExpectedKey.PublicKeyFingerprint = print256(spki(stranger.signPoint()))
		},
		"an unknown key":     func(_ *renewalBench, o *wire.RenewalOperation) { o.Entries[1].ExpectedKey.KeyId = "key-9" },
		"an unknown profile": func(_ *renewalBench, o *wire.RenewalOperation) { o.Entries[1].Profile = "root" },
		"a profile twice":    func(_ *renewalBench, o *wire.RenewalOperation) { o.Entries[1].Profile = "online" },
		"an entry missing":   func(_ *renewalBench, o *wire.RenewalOperation) { o.Entries = o.Entries[:1] },
		"another issuer":     func(_ *renewalBench, o *wire.RenewalOperation) { o.Issuer = "other" },
		"another operator":   func(_ *renewalBench, o *wire.RenewalOperation) { o.Operator.Subject = "other" },
		"no generation":      func(_ *renewalBench, o *wire.RenewalOperation) { o.Generation = 0 },
		"too long": func(b *renewalBench, o *wire.RenewalOperation) {
			o.Entries[1].TbsDer = b.pkis[1].tbs(0, b.piv.signPoint()).with(func(t *tbs) { t.until += day })
		},
		"a CA below it": func(b *renewalBench, o *wire.RenewalOperation) {
			o.Entries[1].TbsDer = b.pkis[1].tbs(0, b.piv.signPoint()).with(func(t *tbs) { t.extensions[0] = constraints(3) })
		},
		"no name limits": func(b *renewalBench, o *wire.RenewalOperation) {
			o.Entries[1].TbsDer = b.pkis[1].tbs(0, b.piv.signPoint()).with(func(t *tbs) { t.extensions = t.extensions[:4] })
		},
		"another issuer's chain": func(b *renewalBench, o *wire.RenewalOperation) {
			o.Entries[1].TbsDer = b.pkis[1].tbs(1, b.piv.signPoint()).der()
		},
		"another subject's CSR": func(b *renewalBench, o *wire.RenewalOperation) { o.Entries[1].CsrDer = o.Entries[0].CsrDer },
	} {
		t.Run(name, func(t *testing.T) {
			b := newRenewalBench(t)
			b.issuer.change = func(o *wire.RenewalOperation) { change(b, o) }
			b.finish("rejected")
		})
	}
}

// An empty csr_der is a field like any other in the digest: "0:\n". The digests were
// computed apart from this code, from the examples of the contract without their csr_der.
func TestRenewalDigestOfAnEmptyCSR(t *testing.T) {
	t.Parallel()
	var examples []struct{ Operation json.RawMessage }
	check(json.Unmarshal(get(os.ReadFile("testdata/renewal_digests.json")), &examples))
	var o wire.RenewalOperation
	check(wire.DecodeStrict(examples[0].Operation, &o))
	for i, want := range []string{
		"v1:sha256:bc58817fa2d87ab731d057e8971c3378be729385a78d6399a84449f1b666f824",
		"v1:sha256:e7c657c3226c2186b5e35cee74fd4b99a47322991acf9d2e053e33a8318b67b5",
	} {
		o.Entries[i].CsrDer = nil
		if got := digestOf(&o, o.Entries[i]); got != want {
			t.Errorf("%s: %s, want %s", o.Entries[i].EntryId, got, want)
		}
	}
}

func TestCertificateRenewalEmptyCSRAllowedWhenSPKIPinned(t *testing.T) {
	t.Parallel()
	for name, empty := range map[string][]byte{"absent": nil, "empty": {}} {
		t.Run(name, func(t *testing.T) {
			b := newRenewalBench(t)
			b.issuer.change = func(o *wire.RenewalOperation) {
				for _, e := range o.Entries {
					e.CsrDer = empty
				}
			}
			b.sign()
			b.sign()
			b.uses(2)
			b.finish(nil)
			b.word(StatusCompleted)
		})
	}

	flip := func(b []byte) []byte {
		b = bytes.Clone(b)
		b[len(b)-1] ^= 1
		return b
	}
	// The issuer's certificate is as it was: only the pin differs, or isn't there.
	for name, change := range map[string]func(*Profile){
		"another key":     func(p *Profile) { p.SubjectPublicKey = flip(p.SubjectPublicKey) },
		"another subject": func(p *Profile) { p.Subject = flip(p.Subject) },
		"no subject":      func(p *Profile) { p.Subject = nil },
		"no key":          func(p *Profile) { p.SubjectPublicKey = nil },
		"neither":         func(p *Profile) { p.Subject, p.SubjectPublicKey = nil, nil },
	} {
		t.Run("pinned "+name, func(t *testing.T) {
			b := newRenewalBench(t)
			b.issuer.change = func(o *wire.RenewalOperation) { o.Entries[1].CsrDer = nil }
			tbs := b.pkis[1].tbs(0, b.piv.signPoint()).der()
			pinned := &b.settings.Profiles[1]
			b.want(CheckCSR(nil, tbs, pinned), nil)
			change(pinned)
			b.want(CheckCSR(nil, tbs, pinned), "rejected")
			if len(pinned.SubjectPublicKey) == 0 {
				b.want(b.settings.Check(), "rejected") // such settings don't even load
				return
			}
			b.restart()
			b.finish("rejected")
			b.uses(0)
		})
	}
	// The pins are as they were: the issuer's certificate differs.
	for name, change := range map[string]func(*tbs){
		"another key":     func(t *tbs) { t.publicKey = flip(t.publicKey) },
		"another subject": func(t *tbs) { t.subject = flip(t.subject) },
	} {
		t.Run("prepared "+name, func(t *testing.T) {
			b := newRenewalBench(t)
			tbs := b.pkis[1].tbs(0, b.piv.signPoint()).with(change)
			b.want(CheckCSR(nil, tbs, &b.settings.Profiles[1]), "rejected")
			b.issuer.change = func(o *wire.RenewalOperation) { o.Entries[1].CsrDer, o.Entries[1].TbsDer = nil, tbs }
			b.finish("rejected")
			b.uses(0)
		})
	}
}

// A certificate request that is there has to be right, although an empty one would do.
func TestCertificateRenewalMalformedOrMismatchedCSRRejected(t *testing.T) {
	t.Parallel()
	// csr is signed by key, whatever it says.
	csr := func(p Profile, key *ecdsa.PrivateKey) []byte { return (&pki{profile: p}).csr(key) }
	for name, change := range map[string]func(*pki) []byte{
		"one byte":      func(*pki) []byte { return []byte{0} },
		"no DER":        func(*pki) []byte { return []byte("not a request") },
		"empty DER":     func(*pki) []byte { return []byte{0x30, 0x00} },
		"cut off":       func(p *pki) []byte { der := p.csr(p.subjectKey); return der[:len(der)-1] },
		"trailing data": func(p *pki) []byte { return append(p.csr(p.subjectKey), 0) },
		"bad signature": func(p *pki) []byte {
			der := p.csr(p.subjectKey)
			der[len(der)-1] ^= 1
			return der
		},
		"signed by another key": func(p *pki) []byte { return p.csr(p384()) },
		"wrong subject": func(p *pki) []byte {
			other := p.profile
			other.Subject = name("Someone else", tests)
			return csr(other, p.subjectKey)
		},
		"wrong key": func(p *pki) []byte {
			other, key := p.profile, p384()
			other.SubjectPublicKey = spki(get(key.PublicKey.Bytes()))
			return csr(other, key)
		},
	} {
		t.Run(name, func(t *testing.T) {
			b := newRenewalBench(t)
			tbs := b.pkis[1].tbs(0, b.piv.signPoint()).der()
			b.want(CheckCSR(nil, tbs, &b.settings.Profiles[1]), nil) // the pins fit
			b.issuer.change = func(o *wire.RenewalOperation) { o.Entries[1].CsrDer = change(b.pkis[1]) }
			b.finish("rejected")
			b.uses(0)
		})
	}
}

// Only an access token for the renewal API goes there.
func TestRenewalSendsNoOtherToken(t *testing.T) {
	t.Parallel()
	with := func(key string, value any) map[string]any {
		c := renewalClaims()
		c[key] = value
		return c
	}
	for name, token := range map[string]string{
		"an ID token":          jwt("JWT", with("aud", renewalClient)),
		"the login token":      jwt("at+jwt", with("aud", renewalClient)),
		"two audiences":        jwt("at+jwt", with("aud", []string{renewalAudience, renewalClient})),
		"the wrong type":       jwt("JWT", renewalClaims()),
		"with openid":          jwt("at+jwt", with("scope", "openid "+renewalScope)),
		"without the scope":    jwt("at+jwt", with("scope", "other")),
		"of another provider":  jwt("at+jwt", with("iss", "https://other.test.invalid")),
		"of another client":    jwt("at+jwt", with("client_id", "other")),
		"for nobody":           jwt("at+jwt", with("sub", "")),
		"expired":              jwt("at+jwt", with("exp", now-1)),
		"that isn't a token":   "opaque",
		"without readable aud": jwt("at+jwt", with("aud", 7)),
	} {
		b := newRenewalBench(t)
		b.token = func() string { return token }
		if _, _, err := b.Next(t.Context()); err == nil {
			t.Errorf("a token %s was accepted", name)
		}
		if len(b.issuer.calls) != 0 {
			t.Errorf("a token %s was sent", name)
		}
	}
	b := newRenewalBench(t)
	b.token = func() string { return jwt("at+jwt", with("aud", renewalAudience)) } // one audience, not in a list
	b.sign()
	first := b.issuer.tokens[0]
	// A token that the issuer stops taking is replaced once.
	b.issuer.refuse = 1
	b.sign()
	if b.signIns != 2 || b.issuer.tokens[len(b.issuer.tokens)-1] == first {
		t.Errorf("%d sign-ins", b.signIns)
	}
	b.issuer.refuse = 99
	b.finish("rejected")
	if b.signIns != 3 {
		t.Errorf("%d sign-ins", b.signIns)
	}
}

// A refusal is an answer: only an issuer that can't be reached, or fails, isn't available.
func TestRenewalRefusals(t *testing.T) {
	t.Parallel()
	const signIn = "The request was refused: the issuer refused the sign-in, so nothing was renewed."
	const unavailable = "The service didn't answer: the issuer isn't available."
	const other = "The request was refused: the issuer didn't accept it."
	for _, c := range []struct {
		status int
		code   wire.RenewalErrorCode // 0: the answer isn't the issuer's JSON
		want   string
	}{
		{401, 0, signIn},
		{401, wire.RenewalUnavailable, signIn},
		{403, 0, signIn},
		{403, wire.RenewalPermissionDenied, "The request was refused: you may not renew these certificates."},
		{400, 0, other},
		{404, 0, other},
		{422, wire.RenewalInvalidRequest, other},
		{409, wire.RenewalInProgress, "The request was refused: another renewal isn't finished yet."},
		{500, 0, unavailable},
		{502, 0, unavailable},
		{503, wire.RenewalUnavailable, unavailable},
	} {
		b := newRenewalBench(t)
		b.issuer.answer = func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(c.status)
			if c.code == 0 {
				io.WriteString(w, "<h1>No</h1>")
				return
			}
			w.Write(get(wire.Encode(&wire.RenewalError{Code: c.code})))
		}
		if _, _, err := b.Next(t.Context()); err == nil || err.Error() != c.want {
			t.Errorf("%d with code %d: %v", c.status, c.code, err)
		}
	}
}

func TestRenewalWithARefusedSignIn(t *testing.T) {
	t.Parallel()
	refused := func(b *renewalBench, want string) {
		t.Helper()
		b.issuer.refuse = 99
		_, _, err := b.Next(t.Context())
		b.want(err, "rejected")
		if err.Error() != want {
			t.Errorf("%q", err)
		}
		b.word("rejected")
		b.issuer.refuse = 0
	}
	const nothing = "The request was refused: the issuer refused the sign-in, so nothing was renewed."
	b := newRenewalBench(t)
	refused(b, nothing)
	b.sign()
	refused(b, nothing) // one of two certificates is of no use
	b.sign()
	// The issuer may have all of them now, so nothing is said about that.
	refused(b, "The request was refused: the issuer refused the sign-in.")
	b.finish(nil)
}

func TestRenewalOfSomeoneElse(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	b.sign()
	b.restart()
	b.token = func() string {
		c := renewalClaims()
		c["sub"] = "other"
		return jwt("at+jwt", c)
	}
	calls := len(b.issuer.calls)
	b.finish("rejected")
	if len(b.issuer.calls) != calls {
		t.Error("the issuer was asked")
	}
}

func TestRenewalSettings(t *testing.T) {
	t.Parallel()
	b := newRenewalBench(t)
	text := get(json.Marshal([]RenewalIssuer{b.settings}))
	if all, err := ReadRenewalIssuers(text); err != nil || len(all) != 1 || all[0].Check() != nil {
		t.Fatal(err)
	}
	for name, change := range map[string]func(*RenewalIssuer){
		"openid":              func(i *RenewalIssuer) { i.Scopes = append(i.Scopes, "openid") },
		"openid in one scope": func(i *RenewalIssuer) { i.Scopes = []string{"a openid"} },
		"offline access":      func(i *RenewalIssuer) { i.Scopes = append(i.Scopes, "offline_access") },
		"no scope":            func(i *RenewalIssuer) { i.Scopes = nil },
		"no audience":         func(i *RenewalIssuer) { i.Audience = "" },
		"the login audience":  func(i *RenewalIssuer) { i.Audience = i.ClientID },
		"no profile":          func(i *RenewalIssuer) { i.Profiles = nil },
		"no validity limit":   func(i *RenewalIssuer) { i.Profiles[0].MaxValiditySecs = 0 },
		"no root":             func(i *RenewalIssuer) { i.Profiles[0].Root = nil },
		"no key":              func(i *RenewalIssuer) { i.Keys = nil },
		"another slot":        func(i *RenewalIssuer) { i.Keys[0].Slot = 0x9a },
		"no address":          func(i *RenewalIssuer) { i.API = "file:///x" },
	} {
		var i RenewalIssuer
		check(json.Unmarshal(get(json.Marshal(b.settings)), &i))
		change(&i)
		if _, err := ReadRenewalIssuers(get(json.Marshal([]RenewalIssuer{i}))); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	for _, bad := range []string{"", "{}", `[{"fort":"x","root_pin":1}]`, string(text) + "[]"} {
		if _, err := ReadRenewalIssuers([]byte(bad)); !errors.As(err, new(Error)) {
			t.Errorf("%.40q: %v", bad, err)
		}
	}
}

// person agrees to everything, and writes down what was shown.
type person struct {
	b      *renewalBench
	shown  []string
	closes int // the n-th review
}

func (p *person) Ask(r Review, asksPIN, _ bool) screen.Answer {
	for _, l := range r.Lines {
		if l.Name == "Checked against" {
			p.shown = append(p.shown, l.Value)
		}
	}
	if p.closes--; p.closes == 0 || !asksPIN {
		return screen.Answer{}
	}
	return screen.Answer{Kind: screen.Agreed, PIN: pin(thePIN)}
}
func (p *person) Wait(step screen.Step, _ *Cancel, work func(uintptr)) {
	text := strings.ReplaceAll(step.Text, "\n", " ")
	if step.Working {
		text += " (" + step.Note + ")"
	}
	p.shown = append(p.shown, text)
	work(0)
}
func (p *person) Report(text string, _, _ bool) { p.shown = append(p.shown, text) }
func (p *person) SystemAsksFIDOPIN() bool       { return false }
func (p *person) WithKey(_ bool, _ uintptr, work func(Key) error) error {
	return work(Key{PIV: p.b.piv})
}

// Not parallel: only one request can be on the screen. The window closes by itself as soon as
// the issuer has the certificates, also while they aren't in use.
func TestRenewalOnTheScreen(t *testing.T) {
	const ready, uploading = "Getting the certificates ready… (This can take a few minutes.)", "Uploading the signed certificates… (This can take a few minutes.)"
	const touch = "If your YubiKey blinks, touch it. Certificate "
	b := newRenewalBench(t)
	show := func(closes int, end screen.RenewalEnd, want ...string) {
		t.Helper()
		p, ended := &person{b: b, closes: closes}, make(chan screen.RenewalEnd, 1)
		screen.ShowRenewal(p, func(context.Context) (*screen.RenewalPlan, error) { return screen.Pinned(b.Renewal), nil },
			func(_ *Renewal, end screen.RenewalEnd) { ended <- end })
		select {
		case got := <-ended:
			if got != end {
				t.Errorf("ended as %+v, want %+v", got, end)
			}
		case <-time.After(20 * time.Second):
			t.Fatal("the window stays")
		}
		if !slices.Equal(p.shown, want) {
			t.Errorf("shown %q, want %q", p.shown, want)
		}
	}
	b.issuer.unused, b.issuer.waiting = true, wire.RenewalActivationNotObserved
	show(2, screen.RenewalEnd{}, ready, ready, "online", touch+"1 of 2", ready, "agent") // closed at the second one
	b.uses(1)
	b.word("cancelled")
	show(0, screen.RenewalEnd{Signed: true}, ready, ready, "agent", touch+"2 of 2", uploading) // the first one isn't signed again
	b.uses(2)
	b.word(StatusInstalling)

	// The upload failed: this is said at once, and the next time sends them without the key.
	b.issuer.unused, b.issuer.installs = false, 1
	b.issuer.install()
	show(0, screen.RenewalEnd{}, ready, ready, "Not all certificates are in use yet.")
	b.issuer.installs = 2
	show(0, screen.RenewalEnd{Installed: true}, ready, uploading)
	b.uses(2)
	b.word(StatusCompleted)
}
