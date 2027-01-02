// SPDX-License-Identifier: Apache-2.0

//go:build desktop && ((linux && !android) || darwin || windows)

package screen

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"fmt"
	"image/png"
	"math/big"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey/screen/screentest"
)

// The main thread is the windows'.
func init() { runtime.LockOSThread() }

func TestMain(m *testing.M) {
	code := 1
	if !screentest.Run(func() { code = m.Run() }) {
		fmt.Fprintln(os.Stderr, "no display")
	}
	os.Exit(code)
}

// picture saves the window if SCREENSHOTS names a folder, for a person to look at.
func picture(t *testing.T, w screentest.Window, name string) {
	t.Helper()
	if folder := os.Getenv("SCREENSHOTS"); folder != "" && runtime.GOOS != "windows" {
		if !w.Save(filepath.Join(folder, name+".png")) {
			t.Error("no picture")
		}
	}
}

func review(title string) hardwarekey.Review {
	return hardwarekey.Review{Title: title, PIN: hardwarekey.PIVPIN, Keys: []string{"Key one (slot 82)", "Key two <b>& spare</b>"}, Lines: []hardwarekey.Line{
		{Name: "Requested by", Value: "tester@test.invalid"},
		{Name: "For", Value: "synthetic-host <b>&amp; not bold</b>"},
		{Name: "Fingerprint", Value: strings.Repeat("0123456789abcdef", 8)},
		{Name: "Valid until", Value: "2027-01-01 00:00:00 UTC"},
	}}
}

// asksAPIN says whether either PIN is named.
func asksAPIN(w screentest.Window) bool {
	return w.Shows(string(hardwarekey.PIVPIN)) || w.Shows(string(hardwarekey.FIDO2PIN))
}

// ask shows a review and returns its window and where its answer comes.
func ask(t *testing.T, r hardwarekey.Review, asksPIN bool) (screentest.Window, chan Answer) {
	t.Helper()
	answer := make(chan Answer, 1)
	go func() { answer <- Native{}.Ask(r, asksPIN, true) }()
	w := screentest.Window(r.Title + " - WorkFort")
	if !w.Wait(true) {
		t.Fatal("no window")
	}
	return w, answer
}

func got(t *testing.T, answer chan Answer) Answer {
	t.Helper()
	select {
	case a := <-answer:
		return a
	case <-time.After(5 * time.Second):
		t.Fatal("no answer")
		return Answer{}
	}
}

func TestAReviewIsReadAndAgreedTo(t *testing.T) {
	began := time.Now()
	r := review("Unlock")
	w, answer := ask(t, r, true)
	for _, l := range r.Lines { // as it is, markup too
		if !w.Shows(l.Name) || !w.Shows(l.Value) {
			t.Errorf("%+v isn't shown", l)
		}
	}
	if !w.Type("123456") || !w.Click("Unlock") {
		t.Fatal("no field or button")
	}
	if early := w.Enabled("Unlock"); time.Since(began) < pauseForTest && (early || len(answer) > 0) {
		t.Fatal("agreed before the pause was over")
	}
	time.Sleep(pauseForTest + 300*time.Millisecond)
	if !w.Enabled("Unlock") {
		t.Error("can't agree with a PIN")
	}
	picture(t, w, "unlock")
	for range 50 { // the button is right as soon as the field has changed
		w.Type("")
		if w.Enabled("Unlock") {
			t.Fatal("can agree without a PIN")
		}
		w.Type("1")
		if !w.Enabled("Unlock") {
			t.Fatal("can't agree with a new PIN")
		}
	}
	w.Type("")
	w.Click("Unlock")
	if len(answer) > 0 {
		t.Fatal("agreed without a PIN")
	}
	w.Type("12345678")
	w.Click("Unlock")
	if a := got(t, answer); a.Kind != Agreed || a.PIN == nil {
		t.Errorf("%+v", a)
	}
	if !w.Wait(false) {
		t.Error("the window stays")
	}
}

const pauseForTest = time.Second

// A key has two PINs, and the wrong one uses up a try.
func TestAReviewNamesItsPIN(t *testing.T) {
	for _, x := range []struct {
		name, title string
		pin         hardwarekey.PINKind
		hint        string
	}{
		{"pin-piv", "Sign a CA certificate", hardwarekey.PIVPIN, "Not the FIDO2 PIN you use to sign in."},
		{"pin-fido2", "Approve", hardwarekey.FIDO2PIN, "Not the PIV PIN."},
	} {
		r := review(x.title)
		r.PIN = x.pin
		w, answer := ask(t, r, true)
		if !w.Shows(string(x.pin)) || !w.Shows(x.hint) {
			t.Errorf("it doesn't say that it wants the %s", x.pin)
		}
		for _, other := range []hardwarekey.PINKind{hardwarekey.PIVPIN, hardwarekey.FIDO2PIN} {
			if other != x.pin && (w.Shows(string(other)) || w.Shows(otherPIN(other))) {
				t.Errorf("it names the %s as its own", other)
			}
		}
		time.Sleep(300 * time.Millisecond)
		picture(t, w, x.name)
		w.Close()
		got(t, answer)
		w.Wait(false)
	}
}

func TestAnotherKeyOrNone(t *testing.T) {
	w, answer := ask(t, review("Approve"), false)
	picture(t, w, "approve-without-pin")
	w.Choose(1)
	if a := got(t, answer); a.Kind != OtherKey || a.Key != 1 {
		t.Errorf("%+v", a)
	}
	w.Wait(false)
	for _, end := range []func(screentest.Window) bool{screentest.Window.Close, func(w screentest.Window) bool { return w.Click("Cancel") }} {
		w, answer := ask(t, review("Approve"), true)
		end(w)
		if a := got(t, answer); a.Kind != Closed {
			t.Errorf("%+v", a)
		}
		w.Wait(false)
	}
}

// importReview is for a file with this many issuers.
func importReview(issuers int, replaces bool) hardwarekey.Review {
	key := func(n int) []byte { return bytes.Repeat([]byte{byte(n)}, 97) }
	var all []hardwarekey.RenewalIssuer
	for i := range issuers {
		name := []string{"home", "office", "lab", "studio"}[i]
		all = append(all, hardwarekey.RenewalIssuer{Issuer: name + "-ca", Fort: "https://" + name + ".example",
			Keys:     []hardwarekey.RenewalKey{{Label: "YubiKey 1", PublicKey: key(3*i + 1)}, {Label: "Spare key", PublicKey: key(3*i + 2)}},
			Profiles: []hardwarekey.Profile{{Name: "online-ca", SubjectPublicKey: key(3*i + 3)}}})
	}
	return hardwarekey.ReviewRenewalIssuers("Import renewal pins", all, replaces)
}

// However many issuers a file has, the window with its buttons fits on a small screen.
func TestManyIssuersScroll(t *testing.T) {
	heights := map[int]int{}
	for _, issuers := range []int{2, 4} {
		r := importReview(issuers, issuers == 4)
		w, answer := ask(t, r, false)
		time.Sleep(300 * time.Millisecond)
		if !w.Shows(r.Intro) || !w.Shows("office-ca") {
			t.Error("not all of it is there")
		}
		picture(t, w, fmt.Sprintf("import-%d-issuers", issuers))
		if runtime.GOOS == "linux" { // elsewhere a picture has other pixels, or there is none
			file := filepath.Join(t.TempDir(), "window.png")
			if !w.Save(file) {
				t.Fatal("no picture")
			}
			f, err := os.Open(file)
			if err != nil {
				t.Fatal(err)
			}
			size, err := png.DecodeConfig(f)
			f.Close()
			if err != nil || size.Height > 768 {
				t.Errorf("%d issuers: %d pixels high, %v", issuers, size.Height, err)
			}
			heights[issuers] = size.Height
		}
		w.Click("Cancel")
		if a := got(t, answer); a.Kind != Closed {
			t.Errorf("%+v", a)
		}
		w.Wait(false)
	}
	if heights[2] != heights[4] {
		t.Errorf("the window grows with the issuers: %v", heights)
	}
}

// The import of renewal pins: nothing to choose or type, only to read and agree to.
func TestAQuestionWithoutAKey(t *testing.T) {
	r := importReview(1, true)
	for _, x := range []struct {
		agreed bool
		end    func(screentest.Window) bool
	}{
		{true, func(w screentest.Window) bool { return w.Click(r.Title) }},
		{false, func(w screentest.Window) bool { return w.Click("Cancel") }},
		{false, screentest.Window.Close},
	} {
		answer := make(chan [2]bool, 1)
		go func() {
			agreed, asked := Confirm(Native{}, r)
			answer <- [2]bool{agreed, asked}
		}()
		w := screentest.Window(r.Title + " - WorkFort")
		if !w.Wait(true) {
			t.Fatal("no window")
		}
		if !w.Shows(r.Intro) {
			t.Error("it doesn't say what happens")
		}
		for _, l := range r.Lines {
			if !w.Shows(l.Name) || !w.Shows(l.Value) {
				t.Errorf("%q isn't shown", l.Value)
			}
		}
		if asksAPIN(w) || w.Shows(systemPIN) || w.Type("1") || w.Choose(0) {
			t.Error("it asks for a key")
		}
		if _, asked := Confirm(Native{}, r); asked {
			t.Error("two questions at once")
		}
		if x.agreed {
			time.Sleep(pauseForTest + 300*time.Millisecond)
			picture(t, w, "import-renewal-pins")
		}
		x.end(w)
		select {
		case got := <-answer:
			if got != [2]bool{x.agreed, true} {
				t.Errorf("%v, want agreed %v", got, x.agreed)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("no answer")
		}
		if !w.Wait(false) || Open() {
			t.Error("the window stays")
		}
	}
}

// firstRenewal is what the first renewal of a fort asks.
func firstRenewal(t *testing.T, changed ...string) hardwarekey.Review {
	t.Helper()
	certificate := func(cn string, path int) (der, public []byte) {
		key, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		c := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{Organization: []string{"Example"}, CommonName: cn}, NotBefore: time.Unix(1_780_000_000, 0), NotAfter: time.Unix(1_880_000_000, 0),
			IsCA: true, BasicConstraintsValid: true, MaxPathLen: path, MaxPathLenZero: path == 0, KeyUsage: x509.KeyUsageCertSign, SignatureAlgorithm: x509.ECDSAWithSHA384}
		if der, err = x509.CreateCertificate(rand.Reader, c, c, &key.PublicKey, key); err != nil {
			t.Fatal(err)
		}
		if public, err = x509.MarshalPKIXPublicKey(&key.PublicKey); err != nil {
			t.Fatal(err)
		}
		return der, public
	}
	root, _ := certificate("Example Root CA", 2)
	d := &hardwarekey.DiscoveredRenewal{Issuer: hardwarekey.RenewalIssuer{Fort: "https://fort.example", API: "https://renew.fort.example", Issuer: "fort-issuing-ca"}}
	signer, _ := certificate("Example Offline CA", 1)
	for _, name := range []string{"online", "agent"} {
		der, public := certificate("Example "+name+" CA", 0)
		c, err := x509.ParseCertificate(der)
		if err != nil {
			t.Fatal(err)
		}
		d.Issuer.Profiles = append(d.Issuer.Profiles, hardwarekey.Profile{Name: name, Root: root, Issuers: [][]byte{signer}, Subject: c.RawSubject, SubjectPublicKey: public, MaxValiditySecs: 14 * 86400})
		d.Ends = append(d.Ends, 1_798_912_800)
	}
	return hardwarekey.ReviewRenewal("Home", d, hardwarekey.RenewalKey{Label: "YubiKey 1", Serial: 12345678}, changed)
}

// The first renewal of a fort: what matters is in sight at once, and the rest below it. It
// says "Continue", because nothing is renewed by that.
func TestTheFirstRenewalOfAFort(t *testing.T) {
	for name, changed := range map[string][]string{"renewal-first": nil, "renewal-changed": {"YubiKeys", "renewal server"}} {
		r := firstRenewal(t, changed...)
		w, answer := ask(t, r, false)
		for _, l := range r.Lines {
			if !w.Shows(l.Name) || !w.Shows(l.Value) {
				t.Errorf("%q isn't shown", l.Name)
			}
		}
		if asksAPIN(w) || w.Type("1") || w.Click(r.Title) {
			t.Error("it asks for more than to go on")
		}
		time.Sleep(pauseForTest + 300*time.Millisecond)
		picture(t, w, name)
		if !w.Click("Continue") {
			t.Error("no button to go on")
		}
		if a := got(t, answer); a.Kind != Agreed {
			t.Errorf("%+v", a)
		}
		w.Wait(false)
	}
}

func TestTheRenewalWithoutItsKey(t *testing.T) {
	keys := []hardwarekey.RenewalKey{{Label: "YubiKey 1", Serial: 12345678}, {Label: "YubiKey 2", Serial: 23456789}}
	for name, x := range map[string]struct {
		err  error
		keys []hardwarekey.RenewalKey
		want string
	}{
		"renewal-no-yubikey":       {hardwarekey.ErrNoDevice, keys, "No YubiKey found. Plug in your YubiKey, then try again."},
		"renewal-wrong-yubikey":    {hardwarekey.ErrWrongKey, keys[:1], "Wrong YubiKey. Plug in YubiKey 1 (serial 12345678), then try again."},
		"renewal-wrong-of-several": {hardwarekey.ErrWrongKey, keys, "Wrong YubiKey. Plug in YubiKey 1 (serial 12345678) or YubiKey 2 (serial 23456789), then try again."},
	} {
		w, done := screentest.Window(reportTitle+" - WorkFort"), make(chan struct{})
		go func() { defer close(done); reportRenewal(Native{}, x.err, x.keys, true) }()
		if !w.Wait(true) {
			t.Fatal("no window")
		}
		time.Sleep(300 * time.Millisecond)
		if !w.Shows(x.want) {
			t.Errorf("%s: it doesn't say so", name)
		}
		picture(t, w, name)
		w.Click("Close")
		<-done
		if !w.Wait(false) {
			t.Error("the window stays")
		}
	}
}

func TestALongReviewScrolls(t *testing.T) {
	r := review("Sign certificate")
	for i := range 30 {
		r.Lines = append(r.Lines, hardwarekey.Line{Name: fmt.Sprintf("Principal %d", i+1), Value: strings.Repeat("long text ", 1+i%12)})
	}
	w, answer := ask(t, r, true)
	time.Sleep(300 * time.Millisecond)
	picture(t, w, "sign-long")
	w.Close()
	got(t, answer)
	w.Wait(false)
}

func TestWaitingStaysUntilTheKeyIsDone(t *testing.T) {
	w := screentest.Window(waitTitle + " - WorkFort")
	cancel, finish, done := &hardwarekey.Cancel{}, make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		Native{}.Wait(Step{Text: touchText, Note: keepText}, cancel, func(uintptr) { <-finish })
	}()
	if !w.Wait(true) {
		t.Fatal("no window")
	}
	if !w.Shows(touchText) || !w.Shows(keepText) || w.Working() {
		t.Error("it doesn't say that it is the person's turn")
	}
	picture(t, w, "waiting")
	if cancel.Cancelled() {
		t.Error("cancelled by itself")
	}
	w.Click("Cancel")
	for range 100 {
		if cancel.Cancelled() && !w.Enabled("Cancel") {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if !cancel.Cancelled() || w.Enabled("Cancel") || !w.Open() {
		t.Error("a cancel must reach the key, once, and leave the window")
	}
	time.Sleep(300 * time.Millisecond) // the button fades
	picture(t, w, "waiting-cancelled")
	close(finish)
	<-done
	if !w.Wait(false) {
		t.Error("the window stays")
	}
}

// While the computer works, a bar moves.
func TestWorkingHasABar(t *testing.T) {
	w := screentest.Window(waitTitle + " - WorkFort")
	for name, step := range map[string]Step{"renewal-getting-ready": gettingReady, "renewal-uploading": uploading,
		"renewal-touch": {Text: "If your YubiKey blinks, touch it.\nCertificate 1 of 2", Note: keepText}} {
		finish, done := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(done)
			Native{}.Wait(step, &hardwarekey.Cancel{}, func(uintptr) { <-finish })
		}()
		if !w.Wait(true) {
			t.Fatal("no window")
		}
		time.Sleep(700 * time.Millisecond)
		if !w.Shows(step.Text) || !w.Shows(step.Note) || w.Working() != step.Working || !w.Enabled("Cancel") {
			t.Errorf("%s: a part isn't right", name)
		}
		picture(t, w, name)
		close(finish)
		<-done
		if !w.Wait(false) {
			t.Error("the window stays")
		}
	}
}

func TestAReport(t *testing.T) {
	w := screentest.Window(reportTitle + " - WorkFort")
	for name, err := range map[string]error{"report-done": nil, "report-failed": hardwarekey.ErrOutcomeUnknown,
		"report-wrong-piv-pin": hardwarekey.WrongPIN(hardwarekey.PIVPIN, 2), "report-wrong-fido2-pin": hardwarekey.WrongPIN(hardwarekey.FIDO2PIN, 1)} {
		done := make(chan struct{})
		go func() { defer close(done); report(Native{}, err, true) }()
		if !w.Wait(true) {
			t.Fatal("no window")
		}
		time.Sleep(100 * time.Millisecond)
		picture(t, w, name)
		w.Click("Close")
		<-done
		if !w.Wait(false) {
			t.Error("the window stays")
		}
	}
}
