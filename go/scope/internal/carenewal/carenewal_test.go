// SPDX-License-Identifier: Apache-2.0

package carenewal

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey/screen"
	"github.com/Work-Fort/Scope/go/scope/internal/host"
	"github.com/Work-Fort/Scope/go/scope/internal/server"
)

func syntheticIssuer(t *testing.T) hardwarekey.RenewalIssuer {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ca := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Synthetic CA"}, NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign, SignatureAlgorithm: x509.ECDSAWithSHA384}
	der, err := x509.CreateCertificate(rand.Reader, ca, ca, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	public, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	return hardwarekey.RenewalIssuer{Fort: "https://fort.test.invalid/", API: "https://issuer.test.invalid", Issuer: "synthetic", Audience: "https://issuer.test.invalid",
		Scopes: []string{"renew"}, IdentityIssuer: "https://id.test.invalid", ClientID: "synthetic-client", RedirectURI: "http://127.0.0.1:1/callback",
		Profiles: []hardwarekey.Profile{{Name: "online", Issuers: [][]byte{der}, Root: der, SubjectPublicKey: public, MaxValiditySecs: 60}},
		Keys:     []hardwarekey.RenewalKey{{KeyID: "one", Label: "One", Serial: 1, Slot: 0x83, PublicKey: public}}}
}

func settingsText(t *testing.T, issuers ...hardwarekey.RenewalIssuer) []byte {
	t.Helper()
	text, err := json.Marshal(issuers)
	if err != nil {
		t.Fatal(err)
	}
	return text
}

const home = "https://fort.test.invalid"

// renewalApp is the app with one fort and a user who picks a file.
type renewalApp struct {
	*Renewals
	t     *testing.T
	pick  string
	busy  bool
	shows atomic.Int32
	// asked is every confirmation. The user agrees, unless answer says something else.
	asked  []hardwarekey.Review
	answer func() screen.AnswerKind
}

// confirmation is the native windows, without a hardware key.
type confirmation struct{ a *renewalApp }

func (c confirmation) Ask(r hardwarekey.Review, asksPIN, _ bool) screen.Answer {
	c.a.asked = append(c.a.asked, r)
	if asksPIN || len(r.Keys) > 0 {
		c.a.t.Error("the confirmation asks for a key")
	}
	if c.a.answer != nil {
		return screen.Answer{Kind: c.a.answer()}
	}
	return screen.Answer{Kind: screen.Agreed}
}
func (c confirmation) Wait(_ string, _ *hardwarekey.Cancel, work func(uintptr)) { work(0) }
func (c confirmation) Report(string, bool, bool)                                { c.a.shows.Add(1) }
func (c confirmation) SystemAsksFIDOPIN() bool                                  { return false }
func (c confirmation) WithKey(bool, uintptr, func(hardwarekey.Key) error) error {
	return hardwarekey.ErrNoDevice
}

func newRenewalApp(t *testing.T, config string) *renewalApp {
	t.Helper()
	a := &renewalApp{t: t}
	var err error
	a.Renewals, err = Open(t.Context(), Options{Config: config, Data: t.TempDir(),
		Browse: func(string) error { t.Error("the browser opened"); return nil },
		Forts: func(context.Context) ([]host.KnownFort, error) {
			return []host.KnownFort{{Name: "home", Label: "Home", Address: home}}, nil
		},
		Main: func() string { return "home" },
		Ask: func(context.Context, string, string, bool) (server.PylonAnswer, error) {
			t.Error("a fort without a sign-in was asked")
			return server.PylonAnswer{}, errors.New("down")
		},
		Clock: func() uint64 { return uint64(time.Now().Unix()) },
		Pick: func(context.Context) ([]string, error) {
			if a.pick == "" {
				return nil, nil
			}
			return []string{a.pick}, nil
		},
		Screen: confirmation{a}, Busy: func() bool { return a.busy }, Emit: func(string, any) {}})
	if err != nil {
		t.Fatal(err)
	}
	return a
}

// choose imports a file with the text, as the page gets it.
func (a *renewalApp) choose(text []byte) (string, error) {
	a.t.Helper()
	a.pick = filepath.Join(a.t.TempDir(), "pins from a download.json")
	if err := os.WriteFile(a.pick, text, 0o644); err != nil {
		a.t.Fatal(err)
	}
	got, err := a.Invoke(a.t.Context(), importPins, json.RawMessage(`{"path":"/not/for/the/page"}`))
	answer, _ := json.Marshal(got)
	return string(answer), err
}

// dispatched: "Renew CA certificates" opens the renewal's own window. Nobody signs in
// before the key is there.
func (a *renewalApp) dispatched() bool {
	a.t.Helper()
	before := a.shows.Load()
	got, err := a.Invoke(a.t.Context(), openOne, json.RawMessage(`{"fort":"`+home+`"}`))
	if got != nil {
		a.t.Errorf("%v", got)
	}
	for range 500 {
		if !screen.Open() {
			break
		}
		time.Sleep(time.Millisecond)
	}
	return err == nil && a.shows.Load() == before+1
}

func (a *renewalApp) pins() []Row {
	a.t.Helper()
	got, err := a.Invoke(a.t.Context(), list, nil)
	if err != nil {
		a.t.Fatal(err)
	}
	return got.([]Row)
}

func TestTheIssuerOfARenewalComesFromTheSettings(t *testing.T) {
	config, issuer := t.TempDir(), syntheticIssuer(t)
	if a := newRenewalApp(t, config); len(a.active) != 0 || a.dispatched() {
		t.Error("an issuer without settings")
	}
	write := func() {
		if err := os.WriteFile(filepath.Join(config, importedFile), settingsText(t, issuer), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write()
	a := newRenewalApp(t, config)
	if len(a.active) != 1 || !a.dispatched() {
		t.Errorf("%d issuers", len(a.active))
	}
	if word, known := a.Status(t.Context()); !known || word != hardwarekey.StatusNone {
		t.Errorf("%v, %v", word, known)
	}
	issuer.Scopes = []string{"renew", "openid"}
	write()
	if a := newRenewalApp(t, config); len(a.active) != 0 {
		t.Error("settings that ask for a sign-in token were accepted")
	}
}

func TestImportedPinsCountAtOnceAndArePrivate(t *testing.T) {
	config := filepath.Join(t.TempDir(), "not there yet")
	a, issuer := newRenewalApp(t, config), syntheticIssuer(t)
	if a.dispatched() {
		t.Error("a renewal without pins")
	}
	elsewhere := issuer
	elsewhere.Fort, elsewhere.Issuer = "https://other.test.invalid", "other"
	// Also the layout of the file stays.
	text := append(settingsText(t, issuer, elsewhere), '\n')
	answer, err := a.choose(text)
	// Without the certificates in use, nobody knows when they end.
	want := `[{"fort":"https://fort.test.invalid","name":"Home","issuer":"synthetic","imported":true,"state":"","following":false},` +
		`{"fort":"https://other.test.invalid","name":"other.test.invalid","issuer":"other","imported":true,"state":"","following":false}]`
	if err != nil || answer != want {
		t.Fatalf("%s, %v", answer, err)
	}
	if !a.dispatched() {
		t.Error("no renewal with the new pins")
	}
	path := filepath.Join(config, importedFile)
	if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, text) {
		t.Errorf("saved: %q, %v", got, err)
	}
	if info, err := os.Stat(path); err != nil || runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Errorf("%v, %v", info.Mode(), err)
	}
	// The next pins take the place of all earlier ones, also after a restart.
	issuer.Issuer, issuer.Keys[0].Label = "throwaway", "Spare"
	if answer, err := a.choose(settingsText(t, issuer)); err != nil || !strings.Contains(answer, `"throwaway"`) || strings.Contains(answer, "other") {
		t.Errorf("%s, %v", answer, err)
	}
	if again := newRenewalApp(t, config).pins(); len(again) != 1 || again[0].Issuer != "throwaway" {
		t.Errorf("after a restart: %+v", again)
	}
	if files, _ := os.ReadDir(config); len(files) != 1 {
		t.Errorf("left over: %v", files)
	}
}

func TestRenewalPinImportRequiresNativeConfirm(t *testing.T) {
	config, old := t.TempDir(), syntheticIssuer(t)
	a := newRenewalApp(t, config)
	before := settingsText(t, old)
	if _, err := a.choose(before); err != nil {
		t.Fatal(err)
	}
	if len(a.asked) != 1 || a.asked[0].Intro != "WorkFort has no pins yet. These will be added." {
		t.Errorf("without earlier pins: %+v", a.asked)
	}
	path := filepath.Join(config, importedFile)
	saved := func() string {
		text, err := os.ReadFile(path)
		if err != nil {
			t.Error(err)
		}
		return string(text)
	}
	inUse := func() string { return a.pins()[0].Issuer }

	next := syntheticIssuer(t)
	next.Issuer, next.Keys[0].Label = "next\u202e", "Spare"
	after := settingsText(t, next)
	a.answer = func() screen.AnswerKind {
		if saved() != string(before) || inUse() != "synthetic" {
			t.Error("the pins changed before the user confirmed")
		}
		// No hardware-key request can open behind the question.
		if !screen.Open() {
			t.Error("the question isn't on the screen")
		}
		return screen.Closed
	}
	a.asked = nil
	if answer, err := a.choose(after); err != nil || answer != "null" {
		t.Errorf("cancelled: %s, %v", answer, err)
	}
	if saved() != string(before) || inUse() != "synthetic" || !a.dispatched() {
		t.Error("cancelling changed the pins")
	}
	sha := func(key []byte) string {
		sum := sha256.Sum256(key)
		text := "SHA-256"
		for pair := range slices.Chunk(sum[:], 2) {
			text += fmt.Sprintf(" %x", pair)
		}
		return text
	}
	want := []hardwarekey.Line{
		{Name: "Issuer", Value: "next⟨U+202E⟩"}, {Name: "Fort", Value: next.Fort},
		{Name: "Hardware key", Value: "Spare"}, {Name: "Fingerprint", Value: sha(next.Keys[0].PublicKey), Code: true},
		{Name: "Certificate for", Value: "online"}, {Name: "Fingerprint", Value: sha(next.Profiles[0].SubjectPublicKey), Code: true},
	}
	if len(a.asked) != 1 || !slices.Equal(a.asked[0].Lines, want) || a.asked[0].Intro != "These pins replace all the pins WorkFort uses now." {
		t.Errorf("shown: %+v", a.asked)
	}

	// A request that opens right after the question keeps the pins that it showed.
	a.answer = func() screen.AnswerKind { a.busy = true; return screen.Agreed }
	if _, err := a.choose(after); err == nil || saved() != string(before) || inUse() != "synthetic" {
		t.Errorf("busy: %v", err)
	}
	a.busy = false

	// The user confirmed what they saw, whatever is in the file by now.
	a.answer = func() screen.AnswerKind {
		if err := os.WriteFile(a.pick, []byte("[]"), 0o600); err != nil {
			t.Error(err)
		}
		return screen.Agreed
	}
	if _, err := a.choose(after); err != nil {
		t.Fatal(err)
	}
	if saved() != string(after) || inUse() != next.Issuer || !a.dispatched() {
		t.Error("the confirmed pins aren't in use")
	}
	if info, err := os.Stat(path); err != nil || runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Errorf("%v, %v", info.Mode(), err)
	}
}

func TestARefusedImportChangesNothing(t *testing.T) {
	config, issuer := t.TempDir(), syntheticIssuer(t)
	a := newRenewalApp(t, config)
	good := settingsText(t, issuer)
	if _, err := a.choose(good); err != nil {
		t.Fatal(err)
	}
	unchanged := func(name string) {
		t.Helper()
		if got, err := os.ReadFile(filepath.Join(config, importedFile)); err != nil || !bytes.Equal(got, good) {
			t.Errorf("%s: the file changed, %v", name, err)
		}
		if files, _ := os.ReadDir(config); len(files) != 1 || !a.dispatched() {
			t.Errorf("%s: %v", name, files)
		}
	}
	changed := func(f func(*hardwarekey.RenewalIssuer)) []byte {
		i := issuer
		f(&i)
		return settingsText(t, i)
	}
	for name, text := range map[string][]byte{
		"not JSON":         []byte("private words"),
		"empty":            nil,
		"no issuer":        []byte("[]"),
		"null":             []byte("null"),
		"two lists":        append(bytes.Clone(good), good...),
		"an unknown field": bytes.Replace(good, []byte(`"api"`), []byte(`"apy"`), 1),
		"no profile":       changed(func(i *hardwarekey.RenewalIssuer) { i.Profiles = nil }),
		"no key":           changed(func(i *hardwarekey.RenewalIssuer) { i.Keys = nil }),
		"a sign-in scope":  changed(func(i *hardwarekey.RenewalIssuer) { i.Scopes = []string{"openid"} }),
		"a fort twice":     settingsText(t, issuer, issuer),
		"too large":        bytes.Repeat([]byte(" "), settingsLimit+1),
	} {
		answer, err := a.choose(text)
		if err == nil || answer != "null" || strings.Contains(err.Error(), "private") || strings.Contains(err.Error(), a.pick) {
			t.Errorf("%s: %s, %v", name, answer, err)
		}
		if err != nil && (!strings.HasPrefix(err.Error(), "The file wasn't imported: ") || !strings.HasSuffix(err.Error(), ". Your existing pins are still in use.")) {
			t.Errorf("%s: %v", name, err)
		}
		if len(a.asked) != 1 { // only for the good file
			t.Errorf("%s: the user was asked", name)
		}
		unchanged(name)
	}
	if _, err := newRenewalApp(t, t.TempDir()).choose(nil); err == nil || err.Error() != "The file wasn't imported: it isn't valid JSON." {
		t.Errorf("without earlier pins: %v", err)
	}

	issuer.Issuer = "another"
	a.busy = true
	if _, err := a.choose(settingsText(t, issuer)); err == nil {
		t.Error("the pins were replaced under an open request")
	}
	a.busy = false
	unchanged("busy")

	for name, pick := range map[string]string{"cancelled": "", "a folder": t.TempDir(), "no such file": filepath.Join(t.TempDir(), "x")} {
		a.pick = pick
		if got, err := a.Invoke(t.Context(), importPins, nil); got != nil || (err == nil) != (pick == "") {
			t.Errorf("%s: %v, %v", name, got, err)
		}
		unchanged(name)
	}
	another := filepath.Join(t.TempDir(), "another.json")
	if err := os.WriteFile(another, settingsText(t, issuer), 0o600); err != nil {
		t.Fatal(err)
	}
	a.Pick = func(context.Context) ([]string, error) { return []string{another, another}, nil }
	if got, err := a.Invoke(t.Context(), importPins, nil); got != nil || err == nil || strings.Contains(err.Error(), another) {
		t.Errorf("several files: %v, %v", got, err)
	}
	unchanged("several files")
	a.Pick = func(context.Context) ([]string, error) { return nil, errors.New("private words") }
	if _, err := a.Invoke(t.Context(), importPins, nil); err == nil || strings.Contains(err.Error(), "private") {
		t.Errorf("no dialog: %v", err)
	}
}
