// SPDX-License-Identifier: Apache-2.0

package screen

import (
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

type source struct{}

func (source) Fetch(id hardwarekey.RequestID) (*hardwarekey.Binding, error) {
	// The same for the whole test, so that the request doesn't change.
	today := uint64(time.Now().Unix()) / 86_400 * 86_400
	key := func(label string) hardwarekey.FIDOKey {
		return hardwarekey.FIDOKey{Label: label, CredentialID: []byte(label)}
	}
	return &hardwarekey.Binding{RequestID: id.String(), Revision: 1, IssuedAt: today, ExpiresAt: today + 2*86_400,
		Identity: "tester@test.invalid", Target: "synthetic-host", Operation: hardwarekey.Approve{
			Approval: hardwarekey.Approval{Action: "Bootstrap a synthetic host"}, Keys: []hardwarekey.FIDOKey{key("Key one"), key("Key two")}}}, nil
}
func (source) Status(hardwarekey.RequestID) (hardwarekey.RemoteOutcome, error) {
	return hardwarekey.Pending, nil
}
func (source) Deliver(hardwarekey.RequestID, uint64, hardwarekey.Outcome) error { return nil }

// script gives prepared answers and writes down what it was asked to show.
type script struct {
	answers         []Answer
	shown           []string
	cancels, system bool
	failed          bool // the last report was about a failure
	noKey           error
	key             hardwarekey.Key
	pin             hardwarekey.PINKind // that the last review named
	waiting         string              // the last text while the key is used
}

func (s *script) Ask(r hardwarekey.Review, asksPIN, front bool) Answer {
	line := r.Title + ", " + r.Keys[r.Key]
	s.pin = r.PIN
	if !asksPIN {
		line += ", no PIN"
	}
	if front {
		line += ", in front"
	}
	s.shown = append(s.shown, line)
	a := s.answers[0]
	s.answers = s.answers[1:]
	return a
}

func (s *script) Wait(step Step, cancel *hardwarekey.Cancel, work func(uintptr)) {
	s.shown = append(s.shown, "waiting")
	if step.Working || step.Text == "" || step.Note != keepText {
		s.shown = append(s.shown, "not for the person")
	}
	s.waiting = step.Text
	if s.cancels {
		cancel.Cancel()
	}
	work(0)
}

func (s *script) Report(text string, failed, front bool) {
	s.shown, s.failed = append(s.shown, text), failed
}
func (s *script) SystemAsksFIDOPIN() bool { return s.system }
func (s *script) WithKey(fido bool, _ uintptr, work func(hardwarekey.Key) error) error {
	if s.noKey != nil {
		return s.noKey
	}
	return work(s.key)
}

type unplugged struct{ panics bool }

func (u unplugged) Exchange([]byte, *hardwarekey.Cancel) ([]byte, error) {
	if u.panics {
		panic("a mistake")
	}
	return nil, hardwarekey.ErrRemoved
}

func play(t *testing.T, s *script) ([]string, hardwarekey.Status) {
	t.Helper()
	journal, err := hardwarekey.OpenFileJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	c := hardwarekey.New(source{}, journal, hardwarekey.SystemClock, hardwarekey.Pinned{})
	id, _ := hardwarekey.ParseRequestID("req_1")
	run(s, c, id)
	return s.shown, c.Status(id)
}

func agreed() Answer { return Answer{Kind: Agreed, PIN: hardwarekey.NewPIN([]byte("123456"))} }

func TestTheStepsOfARequest(t *testing.T) {
	fido := hardwarekey.Key{FIDO: unplugged{}}
	for name, x := range map[string]struct {
		script script
		shown  []string
		status hardwarekey.Status
	}{
		"asks, waits and reports": {script{answers: []Answer{{Kind: OtherKey, Key: 1}, agreed()}, key: fido},
			[]string{"Approve, Key one", "Approve, Key two, in front", "waiting", "The key was removed before it finished."}, "removed"},
		"closing ends quietly":    {script{answers: []Answer{{}}}, []string{"Approve, Key one"}, "cancelled"},
		"cancelling ends quietly": {script{answers: []Answer{agreed()}, cancels: true, key: fido}, []string{"Approve, Key one", "waiting"}, "cancelled"},
		"without a key": {script{answers: []Answer{agreed()}, noKey: hardwarekey.ErrNoDevice},
			[]string{"Approve, Key one", "waiting", "No hardware key found."}, "cancelled"},
		"the system asks for the PIN": {script{answers: []Answer{{Kind: Agreed}}, system: true, noKey: hardwarekey.ErrNoDevice},
			[]string{"Approve, Key one, no PIN", "waiting", "No hardware key found."}, "cancelled"},
		"a mistake in the program": {script{answers: []Answer{agreed()}, key: hardwarekey.Key{FIDO: unplugged{panics: true}}},
			[]string{"Approve, Key one", "waiting", hardwarekey.ErrOutcomeUnknown.Error()}, "outcome_unknown"},
	} {
		t.Run(name, func(t *testing.T) {
			shown, status := play(t, &x.script)
			if !slices.Equal(shown, x.shown) || status != x.status {
				t.Errorf("%q, %s", shown, status)
			}
			if x.script.pin != hardwarekey.FIDO2PIN {
				t.Errorf("an approval asks for the %q", x.script.pin)
			}
			if x.script.system && !strings.HasPrefix(x.script.waiting, "Windows now asks for your hardware key, its FIDO2 PIN and a touch.") {
				t.Errorf("waits with %q", x.script.waiting)
			}
		})
	}
}

// Certificates that aren't all uploaded are shown as a failure.
func TestRenewalReports(t *testing.T) {
	for _, x := range []struct {
		err    error
		text   string
		failed bool
	}{
		{nil, "Done.", false},
		{hardwarekey.ErrPartialInstall, "Not all certificates are in use yet.", true},
	} {
		s := &script{}
		report(s, x.err, true)
		if !slices.Equal(s.shown, []string{x.text}) || s.failed != x.failed {
			t.Errorf("%q, failed %v", s.shown, s.failed)
		}
	}
}
