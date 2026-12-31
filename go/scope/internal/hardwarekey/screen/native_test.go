// SPDX-License-Identifier: Apache-2.0

//go:build desktop && ((linux && !android) || darwin || windows)

package screen

import (
	"bytes"
	"fmt"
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
	return hardwarekey.Review{Title: title, Keys: []string{"Key one (slot 82)", "Key two <b>& spare</b>"}, Lines: []hardwarekey.Line{
		{Name: "Requested by", Value: "tester@test.invalid"},
		{Name: "For", Value: "synthetic-host <b>&amp; not bold</b>"},
		{Name: "Fingerprint", Value: strings.Repeat("0123456789abcdef", 8)},
		{Name: "Valid until", Value: "2027-01-01 00:00:00 UTC"},
	}}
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

// The import of renewal pins: nothing to choose or type, only to read and agree to.
func TestAQuestionWithoutAKey(t *testing.T) {
	key := func(n byte) []byte { return bytes.Repeat([]byte{n}, 97) }
	r := hardwarekey.ReviewRenewalIssuers("Import renewal pins", []hardwarekey.RenewalIssuer{{Issuer: "home-ca", Fort: "https://home.example",
		Keys:     []hardwarekey.RenewalKey{{Label: "YubiKey 1", PublicKey: key(1)}, {Label: "Spare key", PublicKey: key(2)}},
		Profiles: []hardwarekey.Profile{{Name: "online-ca", SubjectPublicKey: key(3)}}}})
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
		for _, l := range r.Lines {
			if !w.Shows(l.Name) || !w.Shows(l.Value) {
				t.Errorf("%q isn't shown", l.Value)
			}
		}
		if w.Shows(pinLabel) || w.Shows(systemPIN) || w.Type("1") || w.Choose(0) {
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
		Native{}.Wait(touchText+"\n\n"+keepText, cancel, func(uintptr) { <-finish })
	}()
	if !w.Wait(true) {
		t.Fatal("no window")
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

func TestAReport(t *testing.T) {
	w := screentest.Window(reportTitle + " - WorkFort")
	for name, err := range map[string]error{"report-done": nil, "report-failed": hardwarekey.ErrOutcomeUnknown} {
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
