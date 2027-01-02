// SPDX-License-Identifier: Apache-2.0

package hardwarekey_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/carenewal"
	. "github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey/screen"
	"github.com/Work-Fort/Scope/go/scope/internal/host"
	"github.com/Work-Fort/Scope/go/scope/internal/server"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

const fortToken = "token-of-the-fort"

// authority is a root with an offline CA for each hardware key, and the current
// certificates below them.
type authority struct {
	rootKey  *ecdsa.PrivateKey
	rootName []byte
	rootSPKI []byte
	root     []byte
}

func newAuthority(cn string) *authority {
	a := &authority{rootKey: p384(), rootName: name(cn, tests)}
	a.rootSPKI = spki(get(a.rootKey.PublicKey.Bytes()))
	a.root = signDER(ca(a.rootName, a.rootName, a.rootSPKI, a.rootSPKI, 2).der(), a.rootKey)
	return a
}

func (a *authority) offline(i int, point []byte) []byte {
	return signDER(ca(issuerName(i), a.rootName, spki(point), a.rootSPKI, 1).der(), a.rootKey)
}

func pool(roots ...[]byte) *x509.CertPool {
	p := x509.NewCertPool()
	for _, r := range roots {
		p.AddCert(get(x509.ParseCertificate(r)))
	}
	return p
}

// discovery is a fort with a renewal, its user at a computer with one hardware key, and
// the issuer behind it. Nobody imported anything.
type discovery struct {
	*renewalBench
	root       *authority
	primary    *virtualPIV // signed the current certificates; the user has b.piv
	descriptor *wire.RenewalDescriptor
	renewals   *carenewal.Renewals
	config     string
	provider   *httptest.Server
	trusted    *x509.CertPool
	known      host.KnownFort
	name       string // what the fort calls itself
	down       bool

	mu      sync.Mutex
	signIns int // at the provider, for the renewal
	asked   []string
	// What the screen showed.
	questions []Review
	reviews   []string
	reports   []string
	before    [2]int // sign-ins and calls to the issuer when the user clicked
	refuses   bool   // the user doesn't agree to a question
	noKey     bool
	news      []carenewal.News
}

func newDiscovery(t *testing.T) *discovery {
	b := newRenewalBench(t)
	d := &discovery{renewalBench: b, root: newAuthority("Synthetic Root"), primary: newVirtualPIV(1000), config: t.TempDir(), name: "synthetic-fort"}
	d.trusted = pool(d.root.root)
	mux := http.NewServeMux()
	d.provider = httptest.NewServer(mux)
	t.Cleanup(d.provider.Close)
	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprintf(w, `{"issuer":%q,"authorization_endpoint":%q,"token_endpoint":%q}`, d.provider.URL, d.provider.URL+"/authorize", d.provider.URL+"/token")
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, _ *http.Request) {
		claims := renewalClaims()
		claims["iss"] = d.provider.URL
		json.NewEncoder(w).Encode(map[string]string{"token_type": "Bearer", "access_token": jwt("at+jwt", claims)})
	})
	d.known = host.KnownFort{Name: "home", Label: "Home", Address: "https://fort.test.invalid", IdentityIssuer: d.provider.URL, SignedIn: true}

	d.descriptor = &wire.RenewalDescriptor{Fort: d.name, Api: b.issuer.URL, Issuer: "synthetic-issuer", IdentityIssuer: d.provider.URL,
		ClientId: renewalClient, RedirectUri: "http://127.0.0.1/callback", Audience: renewalAudience, Scopes: []string{renewalScope},
		SigningKeys: []*wire.RenewalSigningKey{
			{KeyId: "key-0", Label: "YubiKey 1", Serial: 1000, Slot: "83", IssuerCertDer: d.root.offline(1, d.primary.signPoint())},
			{KeyId: "key-1", Label: "YubiKey 2", Serial: 1001, Slot: "83", IssuerCertDer: d.root.offline(0, b.piv.signPoint())}}}
	for i, p := range b.pkis {
		// Signed by the primary key. The renewal asks for the backup.
		d.descriptor.Profiles = append(d.descriptor.Profiles, &wire.RenewalProfileDescriptor{Name: p.profile.Name,
			CurrentCertDer: signDER(d.current(i).der(), d.primary.sign)})
	}
	b.issuer.change = func(o *wire.RenewalOperation) { o.Operator.IdentityIssuer = d.provider.URL }
	// The issuer is on plain http here, which only a fort on plain http may have.
	d.known.Address = "http://fort.test.invalid"
	d.open()
	return d
}

// current is the certificate that is installed for a profile.
func (d *discovery) current(i int) tbs {
	c := d.pkis[i].tbs(1, d.primary.signPoint())
	c.from, c.until = now-12*day, now+2*day+int64(i)*day
	return c
}

// open starts the app, or starts it again.
func (d *discovery) open() { d.openIn(d.t.Context()) }

func (d *discovery) openIn(ctx context.Context) {
	d.renewals = get(carenewal.Open(ctx, carenewal.Options{Config: d.config, Data: d.folder, Trusted: d.trusted, Clock: func() uint64 { return d.now },
		Browse: func(page string) error {
			d.mu.Lock()
			d.signIns++
			d.mu.Unlock()
			q := get(url.Parse(page)).Query()
			if q.Get("resource") != renewalAudience || q.Get("scope") != renewalScope {
				d.t.Errorf("asked for %v", q)
			}
			resp, err := http.Get(q.Get("redirect_uri") + "?code=c&state=" + url.QueryEscape(q.Get("state")))
			if err == nil {
				resp.Body.Close()
			}
			return err
		},
		Forts: func(context.Context) ([]host.KnownFort, error) { return []host.KnownFort{d.known}, nil }, Main: func() string { return "another" },
		Ask: d.ask, Screen: d, Busy: screen.Open, Emit: d.emit, Pick: func(context.Context) ([]string, error) { return nil, nil },
		FollowEvery: time.Millisecond}))
}

func (d *discovery) emit(event string, detail any) {
	if n, ok := detail.(carenewal.News); ok && event == carenewal.Changed {
		d.mu.Lock()
		defer d.mu.Unlock()
		d.news = append(d.news, n)
	}
}

// ask is the fort's Pylon.
func (d *discovery) ask(_ context.Context, fort, path string, asUser bool) (server.PylonAnswer, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.asked = append(d.asked, path)
	if d.down || fort != "home" {
		return server.PylonAnswer{}, errors.New("down")
	}
	if path == "/api/discovery" {
		return server.PylonAnswer{Body: fmt.Appendf(nil, `{"fort":%q,"oidc":{"issuer_url":%q}}`, d.name, d.provider.URL)}, nil
	}
	if path != "/api/services" || !asUser {
		d.t.Errorf("asked for %s, as the user: %v", path, asUser)
	}
	return server.PylonAnswer{Body: fmt.Appendf(nil, `{"services":[],"certificate_renewal":%s}`, get(wire.Encode(d.descriptor)))}, nil
}

func (d *discovery) Ask(r Review, asksPIN, _ bool) screen.Answer {
	if !asksPIN {
		if d.signedIn() != d.before[0] || len(d.issuer.calls) != d.before[1] {
			d.t.Error("a sign-in or Prepare before the user agreed")
		}
		d.questions = append(d.questions, r)
		if d.refuses {
			return screen.Answer{}
		}
		return screen.Answer{Kind: screen.Agreed}
	}
	for _, l := range r.Lines {
		if l.Name == "Checked against" {
			d.reviews = append(d.reviews, l.Value)
		}
	}
	return screen.Answer{Kind: screen.Agreed, PIN: pin(thePIN)}
}
func (d *discovery) Wait(_ screen.Step, _ *Cancel, work func(uintptr)) { work(0) }
func (d *discovery) Report(text string, _, _ bool)                     { d.reports = append(d.reports, text) }
func (d *discovery) SystemAsksFIDOPIN() bool                           { return false }
func (d *discovery) WithKey(_ bool, _ uintptr, work func(Key) error) error {
	if d.noKey {
		return ErrNoDevice
	}
	return work(Key{PIV: d.piv})
}

func (d *discovery) signedIn() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.signIns
}

func (d *discovery) rows(command, args string) []carenewal.Row {
	d.t.Helper()
	got, err := d.renewals.Invoke(d.t.Context(), command, json.RawMessage(args))
	if err != nil {
		d.t.Fatal(err)
	}
	rows, _ := got.([]carenewal.Row)
	return rows
}

// renew is a click on "Renew CA certificates". It returns what the last window said.
func (d *discovery) renew() string {
	d.t.Helper()
	d.questions, d.reviews, d.reports = nil, nil, nil
	d.before = [2]int{d.signedIn(), len(d.issuer.calls)}
	d.rows("certificate_renewal_open", fmt.Sprintf(`{"fort":%q}`, d.known.Address))
	for range 1000 {
		if !screen.Open() {
			if len(d.reports) == 0 {
				return ""
			}
			return d.reports[len(d.reports)-1]
		}
		time.Sleep(10 * time.Millisecond)
	}
	d.t.Fatal("the windows stay")
	return ""
}

// untouched: no token for the renewal, nothing sent to its issuer, no PIN and no signature.
func (d *discovery) untouched(what string) {
	d.t.Helper()
	if n := d.signedIn(); n != 0 || len(d.issuer.calls) != 0 || d.piv.pinsSeen != 0 || d.piv.keyUses != 0 || d.piv.touches != 0 {
		d.t.Errorf("%s: %d sign-ins, calls %q, %d PINs, %d signatures", what, n, d.issuer.calls, d.piv.pinsSeen, d.piv.keyUses)
	}
}

// Not parallel, as the others here: only one request can be on the screen.
//
// From the settings page to new certificates, with nothing imported. The key that is
// plugged in is the backup, its slot has no certificate, and another one signed the
// certificates that are installed.
func TestRenewalSelectedFortNoImport(t *testing.T) {
	d := newDiscovery(t)
	if rows := d.rows("certificate_renewal_pins", ""); len(rows) != 0 {
		t.Errorf("before the fort was asked: %+v", rows)
	}
	want := carenewal.Row{Fort: d.known.Address, Name: "Home", Issuer: "synthetic-issuer", NotAfter: now + 2*day}
	if rows := d.rows("certificate_renewal_discover", ""); !slices.Equal(rows, []carenewal.Row{want}) {
		t.Fatalf("%+v", rows)
	}
	d.untouched("looking at the settings")

	d.refuses = true
	if got := d.renew(); got != "" || len(d.questions) != 1 {
		t.Errorf("not agreed: %q, %d questions", got, len(d.questions))
	}
	d.untouched("not agreed")
	confirmed := filepath.Join(d.config, "certificate-renewal-confirmed.json")
	if _, err := os.Stat(confirmed); err == nil {
		t.Error("pinned without the user's word")
	}

	d.refuses, d.issuer.installs = false, 1
	if got := d.renew(); got != ErrPartialInstall.Error() {
		t.Fatalf("%q", got)
	}
	q := d.questions[0]
	shown := [][2]string{}
	for _, l := range q.Lines[:4] {
		shown = append(shown, [2]string{l.Name, l.Value})
	}
	host := get(url.Parse(d.issuer.URL)).Host
	if !slices.Equal(shown, [][2]string{{"Fort", "Home"}, {"Address", d.known.Address}, {"Renewal server", host}, {"YubiKey", "YubiKey 2, serial 1001"}}) ||
		q.Button() != "Continue" || !q.Short {
		t.Errorf("first: %q, %q", shown, q.Button())
	}
	text := fmt.Sprint(q.Lines)
	for _, x := range [][]byte{d.root.root, d.descriptor.SigningKeys[0].IssuerCertDer, d.descriptor.SigningKeys[1].IssuerCertDer, d.pkis[0].profile.SubjectPublicKey} {
		if !strings.Contains(text, Fingerprint(x)) {
			t.Errorf("a fingerprint is missing in %s", text)
		}
	}
	if !slices.Equal(d.reviews, []string{"online", "agent"}) || d.signedIn() != 1 || d.piv.keyUses != 2 {
		t.Errorf("reviews %q, %d sign-ins, %d signatures", d.reviews, d.signedIn(), d.piv.keyUses)
	}
	if info := get(os.Stat(confirmed)); runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Errorf("mode %o", info.Mode().Perm())
	}
	if rows := d.rows("certificate_renewal_pins", ""); len(rows) != 1 || rows[0].State != "stopped" {
		t.Errorf("installed in part: %+v", rows)
	}

	// After a restart, and with the fort down, it goes on without the key and a question.
	d.down, d.noKey, d.issuer.installs = true, true, 2
	d.open()
	if got := d.renew(); got != "" || len(d.questions) != 0 || d.piv.keyUses != 2 {
		t.Fatalf("resumed: %q, %d questions, %d signatures", got, len(d.questions), d.piv.keyUses)
	}
	// The fort still has the earlier certificates. The new dates count.
	d.down, d.noKey = false, false
	want.NotAfter = now - 30 + 14*day
	for range 2 {
		if rows := d.rows("certificate_renewal_discover", ""); !slices.Equal(rows, []carenewal.Row{want}) {
			t.Errorf("after the renewal: %+v", rows)
		}
		d.open()
	}

	// The next one doesn't ask again. With a shorter current certificate neither.
	shorter := d.current(0)
	shorter.until--
	d.descriptor.Profiles[0].CurrentCertDer = signDER(shorter.der(), d.primary.sign)
	d.issuer.change = func(o *wire.RenewalOperation) {
		o.Operator.IdentityIssuer = d.provider.URL
		x := d.pkis[0].tbs(0, d.piv.signPoint())
		x.until = x.from + 13*day
		o.Entries[0].TbsDer = x.der()
	}
	if got := d.renew(); got != "" || len(d.questions) != 0 || len(d.reviews) != 2 {
		t.Errorf("again: %q, %d questions, reviews %q", got, len(d.questions), d.reviews)
	}

	// A change asks again, and says what changed.
	d.descriptor.SigningKeys = d.descriptor.SigningKeys[:2:2]
	d.descriptor.SigningKeys[0].Label = "Blue key"
	d.refuses = true
	d.renew()
	if len(d.questions) != 1 || d.questions[0].Lines[4] != (Line{Name: "Changed", Value: "YubiKeys"}) {
		t.Errorf("after a change: %+v", d.questions)
	}
}

// installing is a renewal whose certificates are uploaded, and not in use yet.
func installing(t *testing.T) *renewalBench {
	t.Helper()
	b := newRenewalBench(t)
	b.issuer.unused, b.issuer.waiting = true, wire.RenewalActivationNotObserved
	b.sign()
	b.sign()
	_, _, err := b.Next(t.Context())
	b.want(err, ErrUploaded)
	if !b.Installing() || b.InstallStopped() || b.NeedsKey() || b.InstallingSince() != int64(b.now) {
		t.Fatal("it isn't installing")
	}
	return b
}

// The install goes on after the window was closed: the app hears when it has ended.
func TestRenewalFollowsTheInstall(t *testing.T) {
	t.Parallel()
	// follow changes the issuer after a few looks, and returns when the install has ended.
	follow := func(b *renewalBench, change func(*issuer)) {
		looks := 0
		ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
		defer cancel()
		if !b.Follow(ctx, func(context.Context) {
			if looks++; looks == 3 {
				b.issuer.mu.Lock()
				defer b.issuer.mu.Unlock()
				change(b.issuer)
			}
		}) || ctx.Err() != nil {
			t.Error("not followed to its end")
		}
	}

	t.Run("installed", func(t *testing.T) {
		b := installing(t)
		follow(b, func(s *issuer) { s.unused = false; s.install() })
		b.word(StatusCompleted)
		if b.Installing() || b.InstallingSince() != 0 || b.NotAfter() != now-30+14*day || b.signIns != 1 {
			t.Errorf("ends %d, %d sign-ins", b.NotAfter(), b.signIns)
		}
		if b.Follow(t.Context(), nil) {
			t.Error("followed without an install")
		}
	})
	t.Run("failed, and tried again without the key", func(t *testing.T) {
		b := installing(t)
		follow(b, func(s *issuer) { s.unused, s.installs = false, 1; s.install() })
		for range 2 {
			if b.Installing() || !b.InstallStopped() || b.InstallLost() || b.NeedsKey() {
				t.Error("it doesn't say that it stopped")
			}
			b.restart()
		}
		b.issuer.installs = 2
		b.finish(nil)
		b.uses(2)
	})
	t.Run("ended by the issuer", func(t *testing.T) {
		b := installing(t)
		follow(b, func(s *issuer) {
			s.status.State, s.status.CloseReason = wire.RenewalClosed, wire.RenewalClosedExpired
		})
		for range 2 {
			if b.Installing() || b.InstallStopped() || !b.InstallLost() || !b.NeedsKey() {
				t.Error("it doesn't say that new signatures are needed")
			}
			b.restart()
		}
		b.issuer.status = nil
		b.entry()
		if b.InstallLost() {
			t.Error("the next renewal is lost too")
		}
	})
	t.Run("unknown to the issuer", func(t *testing.T) {
		b := installing(t)
		follow(b, func(s *issuer) { s.status.Operation.OperationId = "ren_other" })
		if !b.InstallLost() {
			t.Error("it goes on")
		}
	})
	t.Run("an issuer that is away for a while", func(t *testing.T) {
		b := installing(t)
		b.route(func(http.Handler, http.ResponseWriter, *http.Request) { panic(http.ErrAbortHandler) })
		follow(b, func(s *issuer) { s.unused = false; s.install(); b.route(nil) })
		b.word(StatusCompleted)
	})
	for _, status := range []int{http.StatusForbidden, http.StatusTooManyRequests} {
		t.Run(fmt.Sprintf("a proxy that answers %d for a while", status), func(t *testing.T) {
			b := installing(t)
			b.route(func(_ http.Handler, w http.ResponseWriter, _ *http.Request) { w.WriteHeader(status) })
			follow(b, func(s *issuer) { s.unused = false; s.install(); b.route(nil) })
			b.word(StatusCompleted)
		})
	}
	t.Run("nobody hears of it", func(t *testing.T) {
		b := installing(t)
		b.restart() // without a sign-in, nor one that is asked for
		calls, since := len(b.issuer.calls), b.InstallingSince()
		follow(b, func(*issuer) { b.now += 3600 })
		if !b.InstallStopped() || len(b.issuer.calls) != calls || b.signIns != 1 {
			t.Errorf("stopped: %v, calls %q, %d sign-ins", b.InstallStopped(), b.issuer.calls[calls:], b.signIns)
		}
		// The person goes on: it has as long again.
		claims := renewalClaims()
		claims["exp"] = b.now + 3600
		b.token = func() string { return jwt("at+jwt", claims) }
		b.finish(ErrUploaded)
		if !b.Installing() || b.InstallingSince() != since+3600 {
			t.Errorf("since %d", b.InstallingSince())
		}
	})
}

// After a restart nobody is signed in to the issuer, and the issuer may not notice what is
// in use. What the fort has counts.
func TestRenewalInstallEndsWithWhatTheFortHas(t *testing.T) {
	d := newDiscovery(t)
	d.issuer.unused, d.issuer.waiting = true, wire.RenewalActivationNotObserved
	first, quit := context.WithCancel(t.Context())
	d.openIn(first)
	d.rows("certificate_renewal_discover", "")
	if got := d.renew(); got != "" {
		t.Fatalf("the window stays with %q", got)
	}
	row := func() carenewal.Row {
		t.Helper()
		return d.rows("certificate_renewal_pins", "")[0]
	}
	if r := row(); r.State != "installing" || r.Since != int64(d.now) || r.NotAfter != now+2*day {
		t.Errorf("%+v", r)
	}
	// news waits for what the user is told, without what was told before.
	heard := 0
	news := func(want carenewal.News) {
		t.Helper()
		for range 1000 {
			d.mu.Lock()
			got := slices.Clone(d.news[heard:])
			d.mu.Unlock()
			if len(got) > 0 {
				if heard++; got[0] != want {
					t.Errorf("news %+v, want %+v", got, want)
				}
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("no news, want %+v", want)
	}
	news(carenewal.News{What: "signed"})

	signIns := d.signedIn()
	quit()
	ctx, stop := context.WithCancel(t.Context())
	d.openIn(ctx)
	d.renewals.Follow()
	has := func(i int, der []byte) {
		d.mu.Lock()
		defer d.mu.Unlock()
		d.descriptor.Profiles[i].CurrentCertDer = der
	}
	asked := func() int {
		d.mu.Lock()
		defer d.mu.Unlock()
		return len(d.asked)
	}
	// One of two isn't all of them, and a late end of the earlier one says nothing.
	later := d.current(1)
	later.until = now + 90*day
	has(1, signDER(later.der(), d.primary.sign))
	has(0, d.issuer.staged[0])
	for before := asked(); asked() < before+6; {
		time.Sleep(time.Millisecond)
	}
	if r := row(); r.State != "installing" {
		t.Errorf("with one of two: %+v", r)
	}
	has(1, d.issuer.staged[1])
	ends := int64(now - 30 + 14*day)
	news(carenewal.News{What: "installed", NotAfter: ends})
	if r := row(); r.State != "" || r.Since != 0 || r.NotAfter != ends || d.signedIn() != signIns {
		t.Errorf("%+v, %d more sign-ins", r, d.signedIn()-signIns)
	}
	stop()
	d.open()
	if r := row(); r.State != "" || r.NotAfter != ends {
		t.Errorf("after another restart: %+v", r)
	}
}

// A failed install keeps the row until the fort has the certificates after all.
func TestRenewalStoppedInstallThatWasInUse(t *testing.T) {
	d := newDiscovery(t)
	d.issuer.installs = 1
	d.rows("certificate_renewal_discover", "")
	if got := d.renew(); got != ErrPartialInstall.Error() {
		t.Fatalf("%q", got)
	}
	if r := d.rows("certificate_renewal_discover", "")[0]; r.State != "stopped" || r.Since != 0 {
		t.Errorf("%+v", r)
	}
	for i, p := range d.descriptor.Profiles {
		p.CurrentCertDer = d.issuer.staged[i]
	}
	if r := d.rows("certificate_renewal_discover", "")[0]; r.State != "" || r.NotAfter != now-30+14*day {
		t.Errorf("%+v", r)
	}
}

// Whatever isn't this fort's, under a root that this computer trusts, ends before the user
// signs in for the renewal and before the key gets a PIN.
func TestRenewalDiscoveryWrongFortOrKey(t *testing.T) {
	rogue := newAuthority("Synthetic Root") // the same name, another key
	for name, change := range map[string]func(*discovery){
		"another fort":         func(d *discovery) { d.descriptor.Fort = "other-fort" },
		"no fort":              func(d *discovery) { d.descriptor.Fort = "" },
		"a rogue identity":     func(d *discovery) { d.descriptor.IdentityIssuer = "https://id.evil.invalid" },
		"a redirect elsewhere": func(d *discovery) { d.descriptor.RedirectUri = "http://evil.invalid/callback" },
		"a redirect like loopback": func(d *discovery) {
			d.descriptor.RedirectUri = "http://127.0.0.1.evil.invalid/callback"
		},
		"a redirect with a user": func(d *discovery) { d.descriptor.RedirectUri = "http://localhost@evil.invalid/callback" },
		"an https redirect":      func(d *discovery) { d.descriptor.RedirectUri = "https://127.0.0.1/callback" },
		"plain http for a fort on https": func(d *discovery) {
			d.known.Address = "https://fort.test.invalid"
		},
		"a sign-in scope":    func(d *discovery) { d.descriptor.Scopes = []string{"openid", renewalScope} },
		"offline access":     func(d *discovery) { d.descriptor.Scopes = []string{renewalScope, "offline_access"} },
		"the login audience": func(d *discovery) { d.descriptor.Audience = d.descriptor.ClientId },
		"no signing key":     func(d *discovery) { d.descriptor.SigningKeys = nil },
		"no profile":         func(d *discovery) { d.descriptor.Profiles = nil },
		"no valid slot":      func(d *discovery) { d.descriptor.SigningKeys[0].Slot = "0x83" },
		"a root that isn't trusted": func(d *discovery) {
			d.trusted = pool(newAuthority("Another Root").root)
			d.open()
		},
		"its own root": func(d *discovery) { // all of it is right, but for the root
			d.descriptor.SigningKeys[0].IssuerCertDer = rogue.offline(1, d.primary.signPoint())
			d.descriptor.SigningKeys[1].IssuerCertDer = rogue.offline(0, d.piv.signPoint())
		},
		"one key under another root": func(d *discovery) {
			d.descriptor.SigningKeys[0].IssuerCertDer = rogue.offline(1, d.primary.signPoint())
		},
		"the root as a signing key": func(d *discovery) { d.descriptor.SigningKeys[0].IssuerCertDer = d.root.root },
		"a current certificate of another issuer under the root": func(d *discovery) {
			unrelated := p384()
			c := d.current(0)
			c.issuer = issuerName(7)
			d.descriptor.Profiles[0].CurrentCertDer = signDER(c.der(), unrelated)
		},
		"a current certificate with a wrong signature": func(d *discovery) {
			d.descriptor.Profiles[1].CurrentCertDer = signDER(d.current(1).der(), p384())
		},
	} {
		t.Run(name, func(t *testing.T) {
			d := newDiscovery(t)
			d.rows("certificate_renewal_discover", "") // it was right then
			change(d)
			if d.rows("certificate_renewal_discover", ""); len(d.rows("certificate_renewal_pins", "")) != 0 {
				t.Error("it is listed")
			}
			if _, err := d.renewals.Invoke(t.Context(), "certificate_renewal_open", json.RawMessage(fmt.Sprintf(`{"fort":%q}`, d.known.Address))); err == nil {
				t.Error("it can be opened")
			}
			d.untouched(name)
		})
	}

	t.Run("changed after it was listed", func(t *testing.T) {
		d := newDiscovery(t)
		d.rows("certificate_renewal_discover", "")
		d.descriptor.IdentityIssuer = "https://id.evil.invalid"
		if got := d.renew(); !strings.HasPrefix(got, "The request was refused") || len(d.questions) != 0 {
			t.Errorf("%q", got)
		}
		d.untouched("changed")
	})

	wrong := "Wrong YubiKey. Plug in YubiKey 1 (serial 1000) or YubiKey 2 (serial 1001), then try again."
	for name, x := range map[string]struct {
		change func(*discovery)
		want   string
	}{
		"no key":                           {func(d *discovery) { d.noKey = true }, "No YubiKey found. Plug in your YubiKey, then try again."},
		"another key":                      {func(d *discovery) { d.piv = newVirtualPIV(1002) }, wrong},
		"another key with the same number": {func(d *discovery) { d.piv = newVirtualPIV(1001) }, wrong},
		// The fort lists an issuer that is under the root, but isn't of the key that is plugged in.
		"an unrelated issuer under the same root": {func(d *discovery) {
			d.descriptor.SigningKeys[1].IssuerCertDer = d.root.offline(0, get(p384().PublicKey.Bytes()))
		}, wrong},
	} {
		t.Run(name, func(t *testing.T) {
			d := newDiscovery(t)
			d.rows("certificate_renewal_discover", "")
			x.change(d)
			if got := d.renew(); got != x.want || len(d.questions) != 0 {
				t.Errorf("%q, %d questions", got, len(d.questions))
			}
			d.untouched(name)
		})
	}

	// The issuer chooses who signs. Only that key helps.
	t.Run("the other one of two keys", func(t *testing.T) {
		d := newDiscovery(t)
		d.rows("certificate_renewal_discover", "")
		backup := d.piv
		d.issuer.change = func(o *wire.RenewalOperation) {
			o.Operator.IdentityIssuer = d.provider.URL
			d.piv = d.primary // from now on
		}
		if got := d.renew(); got != "Wrong YubiKey. Plug in YubiKey 2 (serial 1001), then try again." || backup.keyUses+d.primary.pinsSeen != 0 {
			t.Errorf("%q", got)
		}
	})
}

// A renewal can't allow more than the certificates that are installed now.
func TestRenewalProfileCannotExpand(t *testing.T) {
	entry := func(change func(d *discovery, c *tbs)) func(*discovery) {
		return func(d *discovery) {
			d.issuer.change = func(o *wire.RenewalOperation) {
				o.Operator.IdentityIssuer = d.provider.URL
				c := d.pkis[0].tbs(0, d.piv.signPoint())
				change(d, &c)
				o.Entries[0].TbsDer, o.Entries[0].CsrDer = c.der(), nil
			}
		}
	}
	replace := func(c *tbs, n int, with ...[]byte) {
		c.extensions = slices.Replace(slices.Clone(c.extensions), n, n+1, with...)
	}
	const path, limit = 0, 4 // the places of the extensions
	for name, change := range map[string]func(*discovery){
		"another key":     entry(func(_ *discovery, c *tbs) { c.publicKey = spki(get(p384().PublicKey.Bytes())) }),
		"another subject": entry(func(_ *discovery, c *tbs) { c.subject = name("Someone Else", tests) }),
		"a longer path":   entry(func(_ *discovery, c *tbs) { replace(c, path, constraints(1)) }),
		"no path length":  entry(func(_ *discovery, c *tbs) { replace(c, path, constraints(-1)) }),
		"no name limits":  entry(func(_ *discovery, c *tbs) { replace(c, limit) }),
		"wider limits":    entry(func(_ *discovery, c *tbs) { replace(c, limit, ext(30, true, limits("invalid"))) }),
		"a longer life":   entry(func(_ *discovery, c *tbs) { c.until += day }),
		"longer than the fort allows": func(d *discovery) {
			most := int64(7 * day)
			d.descriptor.Profiles[0].MaxValiditySecs = &most
		},
	} {
		t.Run(name, func(t *testing.T) {
			d := newDiscovery(t)
			d.rows("certificate_renewal_discover", "")
			change(d)
			if got := d.renew(); !strings.HasPrefix(got, "The request was refused") || len(d.reviews) != 0 || d.piv.pinsSeen != 0 || d.piv.keyUses != 0 {
				t.Errorf("%q, reviews %q, %d signatures", got, d.reviews, d.piv.keyUses)
			}
		})
	}

	t.Run("what the fort allows can't make it longer", func(t *testing.T) {
		d := newDiscovery(t)
		most := int64(1000 * day)
		d.descriptor.Profiles[0].MaxValiditySecs = &most
		got, err := d.verify()
		if err != nil || got.Issuer.Profiles[0].MaxValiditySecs != 14*day {
			t.Errorf("%+v, %v", got, err)
		}
		most = 0
		if _, err := d.verify(); err == nil {
			t.Error("no validity at all was accepted")
		}
	})

	t.Run("a shorter path", func(t *testing.T) {
		d := newDiscovery(t)
		longer := d.current(0)
		replace(&longer, path, constraints(1))
		d.descriptor.Profiles[0].CurrentCertDer = signDER(longer.der(), d.primary.sign)
		d.rows("certificate_renewal_discover", "")
		if got := d.renew(); got != "" {
			t.Errorf("%q", got)
		}
	})

	// Limits that a renewed certificate can't have would be lost.
	for name, x := range map[string][]byte{
		"a purpose":                    ext(37, false, ber(0x30, []byte{0x06, 0x08, 0x2b, 6, 1, 5, 5, 7, 3, 1})),
		"a policy":                     ext(36, true, ber(0x30, []byte{0x80, 0x01, 0x00})),
		"a critical unknown extension": ber(0x30, []byte{0x06, 0x03, 0x2a, 0x03, 0x04, 0x01, 0x01, 0xff, 0x04, 0x02, 0x05, 0x00}),
	} {
		t.Run(name, func(t *testing.T) {
			d := newDiscovery(t)
			c := d.current(0)
			c.extensions = append(c.extensions, x)
			d.descriptor.Profiles[0].CurrentCertDer = signDER(c.der(), d.primary.sign)
			if _, err := d.verify(); err == nil {
				t.Error("accepted")
			}
		})
	}

	// Pins that the user imported count instead, also where the fort says something else.
	t.Run("imported pins", func(t *testing.T) {
		d := newDiscovery(t)
		own := d.settings
		own.Fort, own.IdentityIssuer, own.RedirectURI, own.Keys = d.known.Address, d.provider.URL, "http://127.0.0.1/callback", slices.Clone(own.Keys)
		own.Keys[0].Label = "Imported key"
		check(os.WriteFile(filepath.Join(d.config, "certificate-renewal.json"), get(json.Marshal([]RenewalIssuer{own})), 0o600))
		d.open()
		before := get(os.ReadFile(filepath.Join(d.config, "certificate-renewal.json")))
		d.descriptor.Api = "http://another.test.invalid"
		d.rows("certificate_renewal_discover", "")
		backup := d.piv
		d.piv = newVirtualPIV(5)
		if got := d.renew(); got != "Wrong YubiKey. Plug in Imported key (serial 1001), then try again." {
			t.Errorf("%q", got)
		}
		d.piv = backup
		// Its certificates are under a root of their own.
		d.issuer.change = func(o *wire.RenewalOperation) { o.Operator.IdentityIssuer = d.provider.URL }
		if got := d.renew(); got != "" || len(d.questions) != 0 {
			t.Errorf("%q, %d questions", got, len(d.questions))
		}
		if after := get(os.ReadFile(filepath.Join(d.config, "certificate-renewal.json"))); !bytes.Equal(before, after) {
			t.Error("the imported pins changed")
		}
		if _, err := os.Stat(filepath.Join(d.config, "certificate-renewal-confirmed.json")); err == nil {
			t.Error("other pins were saved")
		}
	})
}

func (d *discovery) verify() (*DiscoveredRenewal, error) {
	return VerifyRenewalDescriptor(d.descriptor, SelectedFort{Address: d.known.Address, Name: d.name, IdentityIssuer: d.provider.URL, Trusted: d.trusted}, now)
}

// The root of the fort's own connection counts also if the system's list can't be searched.
func TestRenewalRootOfTheConnection(t *testing.T) {
	d := newDiscovery(t)
	fort := SelectedFort{Address: d.known.Address, Name: d.name, IdentityIssuer: d.provider.URL, Trusted: x509.NewCertPool()}
	if _, err := VerifyRenewalDescriptor(d.descriptor, fort, now); err == nil {
		t.Error("without any root")
	}
	fort.Roots = []*x509.Certificate{get(x509.ParseCertificate(d.root.root))}
	if got, err := VerifyRenewalDescriptor(d.descriptor, fort, now); err != nil || got.NotAfter() != now+2*day {
		t.Errorf("%+v, %v", got, err)
	}
	// Once the current certificates have ended, it still says so.
	if got, err := VerifyRenewalDescriptor(d.descriptor, fort, now+5*day); err != nil || got.NotAfter() != now+2*day {
		t.Errorf("ended: %+v, %v", got, err)
	}
}
