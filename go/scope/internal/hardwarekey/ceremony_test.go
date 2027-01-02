// SPDX-License-Identifier: Apache-2.0

package hardwarekey_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
	"unicode/utf8"

	"filippo.io/age"

	. "github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

// The acceptance matrix, with keys in software: every capability over every transport's
// framing, through each way it can go wrong.
// Real devices are a separate, manual check (docs/hardware-key.md).

type what string

const (
	approve what = "approve"
	sign    what = "sign"
	unlock  what = "unlock"
)

// via: card is NFC on Android and PC/SC on a computer; both move plain APDUs.
type via string

const (
	byCard via = "card"
	byUSB  via = "usb"
)

var vias = []via{byCard, byUSB}

type bench struct {
	t        *testing.T
	what     what
	via      via
	piv      [2]*virtualPIV
	fido     [2]*virtualFIDO
	pki      *pki
	secrets  *secrets
	profiles []UnlockProfile
	service  *service
	now      uint64
	folder   string
	*Ceremony
}

var req1 = get(ParseRequestID("req_1"))

func newBench(t *testing.T, what what, via via) *bench {
	b := &bench{t: t, what: what, via: via, piv: [2]*virtualPIV{newVirtualPIV(1001), newVirtualPIV(1002)},
		fido: [2]*virtualFIDO{newVirtualFIDO("one"), newVirtualFIDO("two")}, now: now, folder: t.TempDir()}
	b.pki = newPKI(b.piv[0].signPoint(), b.piv[1].signPoint())
	b.secrets = newSecrets(b.piv[0].unlockPoint(), b.piv[1].unlockPoint())
	var o Operation
	switch what {
	case approve:
		o = Approve{Approval{"Bootstrap a synthetic host", [32]byte(random(32))}, []FIDOKey{b.fido[0].key("Key one"), b.fido[1].key("Key two")}}
	case sign:
		o = SignCertificate{[]CertificateRequest{b.pki.request(0, b.piv[0].signKey("Key one")), b.pki.request(1, b.piv[1].signKey("Key two"))}}
	case unlock:
		o = Unlock{b.secrets.sops, []PIVKey{b.piv[0].unlockKey("Key one"), b.piv[1].unlockKey("Key two")}}
	}
	b.service = newService(t, o)
	b.restart()
	return b
}

// restart: the app was killed and started again.
func (b *bench) restart() {
	journal := get(OpenFileJournal(b.folder))
	b.Ceremony = New(b.service, journal, func() uint64 { return b.now }, Pinned{Profiles: []Profile{b.pki.profile}, UnlockProfiles: b.profiles,
		Recipients: []string{b.secrets.sops.Recipient, b.secrets.other.Recipient().String()}, Formats: []DocumentFormat{AgeJSON{}, sops{}}})
}

// enroll puts a slot of the first key in the app itself, with this rule.
func (b *bench) enroll(key PIVKey, rule TouchRule) {
	b.profiles = []UnlockProfile{{Serial: key.Serial, Slot: key.Slot, PublicKey: key.PublicKey, Touch: rule}}
	b.restart()
}

func (b *bench) run(enrolled, connected int, code string) error {
	return b.runWith(enrolled, connected, code, &Cancel{})
}

func (b *bench) runWith(enrolled, connected int, code string, cancel *Cancel) error {
	p, err := b.Prepare(req1, enrolled)
	if err != nil {
		return err
	}
	piv, fido := b.piv[connected], b.fido[connected]
	piv.cancel, fido.cancel = cancel, cancel
	var key Key
	switch {
	case b.what == approve && b.via == byCard:
		key.FIDO, err = OpenNFCCTAP(&nfc{key: fido})
	case b.what == approve:
		key.FIDO, err = OpenCTAPHID(&hid{key: fido})
	case b.via == byCard:
		key.PIV = piv
	default:
		key.PIV, err = OpenCCID(&usb{key: piv})
	}
	if err != nil {
		return err
	}
	return b.Execute(p, p.Consent(), key, pin(code), cancel)
}

func (b *bench) touch(t touch) {
	for i := range 2 {
		b.piv[i].touch, b.fido[i].touch = t, t
	}
}

func (b *bench) pinsSeen() int {
	return b.piv[0].pinsSeen + b.piv[1].pinsSeen + b.fido[0].pinsSeen + b.fido[1].pinsSeen
}
func (b *bench) keyUses() int {
	return b.piv[0].keyUses + b.piv[1].keyUses + b.fido[0].keyUses + b.fido[1].keyUses
}

// want compares an error: with code only if it is one of the words with a reason.
func (b *bench) want(got error, want any) {
	b.t.Helper()
	if code, ok := want.(string); ok {
		var e Error
		if !errors.As(got, &e) || e.Code != code {
			b.t.Fatalf("got %v, want %s", got, code)
		}
		return
	}
	if want == nil && got != nil || want != nil && got != want {
		b.t.Fatalf("got %v, want %v", got, want)
	}
}

func (b *bench) counts(pins, uses int) {
	b.t.Helper()
	if b.pinsSeen() != pins || b.keyUses() != uses {
		b.t.Fatalf("%d PINs and %d uses of a key, want %d and %d", b.pinsSeen(), b.keyUses(), pins, uses)
	}
}

func (b *bench) deliveries(n int) {
	b.t.Helper()
	if len(b.service.delivered) != n {
		b.t.Fatalf("%d results delivered, want %d", len(b.service.delivered), n)
	}
}

func (b *bench) state(want Status) {
	b.t.Helper()
	if got := b.Status(req1); got != want {
		b.t.Fatalf("status %q, want %q", got, want)
	}
}

// each runs a check for every capability over every transport.
func each(t *testing.T, f func(*bench)) {
	for _, w := range []what{approve, sign, unlock} {
		for _, v := range vias {
			t.Run(string(w)+" by "+string(v), func(t *testing.T) {
				t.Parallel()
				f(newBench(t, w, v))
			})
		}
	}
}

func TestCompletesAndDeliversOnce(t *testing.T) {
	t.Parallel()
	each(t, func(b *bench) {
		b.state(StatusNone)
		b.want(b.run(0, 0, thePIN), nil)
		b.state(StatusCompleted)
		b.counts(1, 1)
		b.deliveries(1)
		switch o := b.service.delivered[0].(type) {
		case Certificate:
			tbs := b.pki.tbs(0, b.piv[0].signPoint()).der()
			if !bytes.Equal(o.DER[4:4+len(tbs)], tbs) {
				t.Error("another certificate was signed")
			}
		case Sealed:
			// Only the selected secret: not the others, and not the identity.
			if o.Recipient != b.secrets.recipient.Recipient().String() || unseal(o.Sealed, b.secrets.recipient) != hidden {
				t.Error("not the selected secret for the pinned recipient")
			}
		}
		// Also after a restart, it doesn't run again.
		b.restart()
		b.state(StatusCompleted)
		b.want(b.run(0, 0, thePIN), ErrAlreadyDone)
		b.counts(1, 1)
	})
}

func TestAWrongKeyGetsNoPIN(t *testing.T) {
	t.Parallel()
	each(t, func(b *bench) {
		b.want(b.run(0, 1, thePIN), ErrWrongKey)
		b.counts(0, 0)
		if b.piv[1].slotsRead != 0 {
			t.Error("a slot of an unknown key was probed")
		}
		b.state("wrong_key")
		b.want(b.run(0, 0, thePIN), nil) // the right one still can
	})
}

func TestTheSecondKeyRecovers(t *testing.T) {
	t.Parallel()
	each(t, func(b *bench) {
		b.want(b.run(1, 1, thePIN), nil)
		b.deliveries(1)
		if b.piv[0].commands != 0 {
			t.Error("the first key was used")
		}
	})
}

// pinKind is the PIN that the bench's operation needs.
func (b *bench) pinKind() PINKind {
	if b.what == approve {
		return FIDO2PIN
	}
	return PIVPIN
}

func TestAWrongPINIsSentOnce(t *testing.T) {
	t.Parallel()
	each(t, func(b *bench) {
		left := 2
		if b.what == approve {
			left = 7
		}
		b.want(b.run(0, 0, "000000"), WrongPIN(b.pinKind(), left))
		b.counts(1, 0)
		b.deliveries(0)
		b.want(b.run(0, 0, thePIN), nil)
	})
}

func TestABlockedPINIsReported(t *testing.T) {
	t.Parallel()
	each(t, func(b *bench) {
		b.piv[0].retries, b.fido[0].retries = 0, 0
		b.want(b.run(0, 0, thePIN), PINBlocked(b.pinKind()))
		b.counts(1, 0)
	})
}

func TestCancellingBeforeOrDuringTheTouchDeliversNothing(t *testing.T) {
	t.Parallel()
	each(t, func(b *bench) {
		cancel := &Cancel{}
		cancel.Cancel()
		b.want(b.runWith(0, 0, thePIN, cancel), ErrCancelled)
		b.counts(0, 0)

		b.touch(cancelled)
		b.want(b.run(0, 0, thePIN), ErrCancelled)
		b.deliveries(0)
		b.state("cancelled")

		p := get(b.Prepare(req1, 0))
		b.state(StatusOpen)
		b.Dismiss(p)
		b.state("cancelled")
		// What was closed can't be agreed to any more.
		b.want(b.Execute(p, p.Consent(), Key{PIV: b.piv[0]}, pin(thePIN), &Cancel{}), "stale")
	})
}

func TestNoTouchEndsWithoutAResult(t *testing.T) {
	t.Parallel()
	each(t, func(b *bench) {
		b.touch(timesOut)
		b.want(b.run(0, 0, thePIN), ErrTouchTimeout)
		b.counts(1, 0)
		b.touch(given)
		b.want(b.run(0, 0, thePIN), nil)
	})
}

func TestRemovalBeforeTheKeyIsAskedCanStartOver(t *testing.T) {
	t.Parallel()
	for _, v := range vias {
		for _, w := range []what{sign, unlock} {
			// Each command up to and with the PIN; the one after asks the key.
			for command := 1; command <= 5; command++ {
				b := newBench(t, w, v)
				b.piv[0].removeAt = command
				b.want(b.run(0, 0, thePIN), ErrRemoved)
				b.piv[0].removeAt = 0
				b.want(b.run(0, 0, thePIN), nil)
			}
			b := newBench(t, w, v)
			b.piv[0].removeAt = 6
			b.want(b.run(0, 0, thePIN), ErrOutcomeUnknown)
		}
	}
}

func TestRemovalAfterTheKeyIsAskedIsNeverRepeated(t *testing.T) {
	t.Parallel()
	each(t, func(b *bench) {
		b.touch(removed)
		b.want(b.run(0, 0, thePIN), ErrOutcomeUnknown)
		b.counts(1, 1)
		b.touch(given)
		// Not now, not with the other key, and not after a restart.
		b.want(b.run(0, 0, thePIN), ErrOutcomeUnknown)
		b.restart()
		b.state("outcome_unknown")
		b.want(b.run(1, 1, thePIN), ErrOutcomeUnknown)
		b.counts(1, 1)
		// The service's word settles it.
		b.service.remote = Closed
		b.want(b.run(0, 0, thePIN), "stale")
		b.service.remote = Completed
		b.want(b.run(0, 0, thePIN), ErrAlreadyDone)
		b.state(StatusCompleted)
		b.counts(1, 1)
	})
}

// faulty is a key whose private-key operation ends with an error that doesn't say
// whether it acted.
type faulty struct {
	*virtualPIV
	err    error
	panics bool
}

func (f faulty) Transmit(apdu []byte) ([]byte, error) {
	if apdu[1] == 0x87 {
		f.keyUses++
		if f.panics {
			panic("a mistake in a transport")
		}
		return nil, f.err
	}
	return f.virtualPIV.Transmit(apdu)
}

func TestAnyUnclearEndIsAnUnknownOutcome(t *testing.T) {
	t.Parallel()
	for _, w := range []what{sign, unlock} {
		for _, f := range []faulty{{err: errors.New("i/o " + thePIN)}, {err: Device(0)}, {err: ErrStorage}, {err: Service("x")}, {panics: true}} {
			b := newBench(t, w, byCard)
			f.virtualPIV = b.piv[0]
			p := get(b.Prepare(req1, 0))
			err := error(ErrOutcomeUnknown)
			func() {
				defer func() {
					if (recover() != nil) != f.panics {
						t.Error("the panic went another way")
					}
				}()
				err = b.Execute(p, p.Consent(), Key{PIV: f}, pin(thePIN), &Cancel{})
			}()
			b.want(err, ErrOutcomeUnknown)
			b.state("outcome_unknown")
			b.want(b.run(0, 0, thePIN), ErrOutcomeUnknown)
			b.counts(1, 1)
		}
	}
}

func TestALostAnswerIsSettledByTheRequestID(t *testing.T) {
	t.Parallel()
	each(t, func(b *bench) {
		b.service.losesAnswer = true
		b.want(b.run(0, 0, thePIN), ErrOutcomeUnknown)
		b.restart()
		b.want(b.run(0, 0, thePIN), ErrAlreadyDone)
		b.deliveries(1)
		b.counts(1, 1)
	})
}

func TestStaleRequestsAreRefused(t *testing.T) {
	t.Parallel()
	each(t, func(b *bench) {
		// Expired before it is shown.
		b.service.binding.ExpiresAt = now
		b.want(b.run(0, 0, thePIN), "stale")
		b.service.binding.ExpiresAt = now + 300
		// Issued in the future.
		b.service.binding.IssuedAt = now + 61
		b.want(b.run(0, 0, thePIN), "stale")
		b.service.binding.IssuedAt = now - 10
		// Expired while it is shown.
		p := get(b.Prepare(req1, 0))
		b.now = now + 300
		b.want(b.Execute(p, p.Consent(), Key{PIV: b.piv[0]}, pin(thePIN), &Cancel{}), "stale")
		b.now = now
		// Changed after it was shown.
		b.service.changeAt = b.service.fetches + 2
		b.want(b.run(0, 0, thePIN), "stale")
		// Another request comes back.
		b.service.binding.RequestID = "req_2"
		b.want(b.run(0, 0, thePIN), "stale")
		b.counts(0, 0)
	})
}

func TestConsentIsForOneReviewOnly(t *testing.T) {
	t.Parallel()
	b := newBench(t, sign, byCard)
	other := get(b.Prepare(req1, 1)).Consent()
	key := Key{PIV: b.piv[0]}
	b.want(b.Execute(get(b.Prepare(req1, 0)), other, key, pin(thePIN), &Cancel{}), "stale")
	b.want(b.Execute(get(b.Prepare(req1, 0)), nil, key, pin(thePIN), &Cancel{}), "stale")
	if b.piv[0].commands != 0 {
		t.Error("the key was used")
	}
	// Neither counts twice, not even at the same time.
	b.touch(timesOut)
	p := get(b.Prepare(req1, 0))
	consent := p.Consent()
	results := make(chan error, 8)
	for range cap(results) {
		go func() { results <- b.Execute(p, consent, key, pin(thePIN), &Cancel{}) }()
	}
	var codes []string
	for range cap(results) {
		var e Error
		errors.As(<-results, &e)
		codes = append(codes, e.Code)
	}
	slices.Sort(codes)
	if codes[7] != "touch_timeout" || codes[6] != "stale" {
		t.Errorf("one agreement ran as %q", codes)
	}
	b.want(b.Execute(get(b.Prepare(req1, 0)), consent, key, pin(thePIN), &Cancel{}), "stale")
	b.counts(1, 0)
}

// TestNobodyChangesWhatWasShown: not the service's object either.
func TestNobodyChangesWhatWasShown(t *testing.T) {
	t.Parallel()
	b := newBench(t, sign, byCard)
	p := get(b.Prepare(req1, 0))
	lines := p.Review().Lines
	lines[0].Value = "changed"
	if p.Review().Lines[0].Value != "synthetic-host" {
		t.Error("the review can be changed")
	}
	choice := &b.service.binding.Operation.(SignCertificate).Choices[0]
	choice.TBS[len(choice.TBS)-1] ^= 1
	b.want(b.Execute(p, p.Consent(), Key{PIV: b.piv[0]}, pin(thePIN), &Cancel{}), "stale")
	b.counts(0, 0)
}

func TestCapabilitiesNeverStandInForEachOther(t *testing.T) {
	t.Parallel()
	each(t, func(b *bench) {
		p := get(b.Prepare(req1, 0))
		key := Key{PIV: b.piv[0]}
		if b.what != approve {
			key = Key{FIDO: get(OpenCTAPHID(&hid{key: b.fido[0]}))}
		}
		if p.UsesFIDO() != (b.what == approve) {
			t.Error("the wrong interface is asked for")
		}
		if got := p.Review().PIN; got != b.pinKind() {
			t.Errorf("asks for the %q, want the %s", got, b.pinKind())
		}
		b.want(b.Execute(p, p.Consent(), key, pin(thePIN), &Cancel{}), "unsupported")
		b.counts(0, 0)
	})
}

func TestUnsuitableKeysAreRefusedBeforeThePIN(t *testing.T) {
	t.Parallel()
	each(t, func(b *bench) {
		b.piv[0].hasPIV, b.fido[0].hasPIN = false, false
		b.want(b.run(0, 0, thePIN), "unsupported")
		b.piv[0].hasPIV = true
		for _, policy := range []byte{0, 1, 3, 4} {
			b.piv[0].touchPolicy = policy
			b.want(b.run(0, 0, thePIN), "unsupported")
		}
		b.counts(0, 0)
	})
}

func TestACachedTouchNeedsAnEnrolledUnlockProfile(t *testing.T) {
	t.Parallel()
	for _, v := range vias {
		b := newBench(t, unlock, v)
		b.piv[0].touchPolicy = 3
		key := b.piv[0].unlockKey("Key one")
		// Not without a profile, not with one that doesn't say so, and not with one for
		// another key, slot or public key.
		b.want(b.run(0, 0, thePIN), "unsupported")
		b.enroll(key, TouchAlways)
		b.want(b.run(0, 0, thePIN), "unsupported")
		others := []PIVKey{key, key, key}
		others[0].Serial++
		others[1].Slot++
		others[2].PublicKey = b.piv[1].unlockPoint()
		for _, other := range others {
			b.enroll(other, TouchAlwaysOrCached)
			b.want(b.run(0, 0, thePIN), "unsupported")
		}
		b.enroll(key, TouchAlwaysOrCached)
		// "Never" stays refused, and so do policies that don't exist.
		for _, policy := range []byte{0, 1, 4} {
			b.piv[0].touchPolicy = policy
			b.want(b.run(0, 0, thePIN), "unsupported")
		}
		b.counts(0, 0)
		b.piv[0].touchPolicy = 3
		b.want(b.run(0, 0, thePIN), nil)
		b.deliveries(1)
	}
	// A touch rule that is left out of the settings means "always".
	var p UnlockProfile
	check(json.Unmarshal([]byte(`{"serial":1,"slot":130,"public_key":[4]}`), &p))
	if p.Touch != TouchAlways || p.PublicKey[0] != 4 {
		t.Errorf("%+v", p)
	}
	if json.Unmarshal([]byte(`{"touch":"never"}`), &p) == nil {
		t.Error("an unknown touch rule was accepted")
	}
}

func TestSigningNeverTakesACachedTouch(t *testing.T) {
	t.Parallel()
	for _, v := range vias {
		b := newBench(t, sign, v)
		b.piv[0].touchPolicy = 3
		// Not even with an unlock profile for the signing slot.
		b.enroll(b.piv[0].signKey("Key one"), TouchAlwaysOrCached)
		b.want(b.run(0, 0, thePIN), "unsupported")
		b.counts(0, 0)
	}
}

// TestEachUnlockInTheCacheWindowNeedsItsOwnConfirmation: while the key answers without a
// touch, the native screen is what is left.
func TestEachUnlockInTheCacheWindowNeedsItsOwnConfirmation(t *testing.T) {
	t.Parallel()
	second := get(ParseRequestID("req_2"))
	b := newBench(t, unlock, byCard)
	b.piv[0].touchPolicy = 3
	b.enroll(b.piv[0].unlockKey("Key one"), TouchAlwaysOrCached)
	first := get(b.Prepare(req1, 0))
	oldConsent := first.Consent()
	b.Dismiss(first)
	b.want(b.run(0, 0, thePIN), nil)
	if b.piv[0].touches != 1 {
		t.Fatal("no touch")
	}
	// Another request, for another recipient.
	recipient := b.secrets.other.Recipient().String()
	o := b.service.binding.Operation.(Unlock)
	o.Unlock.Recipient = recipient
	b.service.binding.RequestID, b.service.binding.Operation = "req_2", o
	b.service.remote, b.service.delivered = Pending, nil
	b.piv[0].commands = 0
	review := func() *Prepared {
		p := get(b.Prepare(second, 0))
		lines := p.Review().Lines
		if !slices.Contains(lines, Line{Name: "Recipient fingerprint", Value: fingerprint(recipient)}) || !slices.ContainsFunc(lines, func(l Line) bool { return l.Name == "Touch" }) {
			t.Fatalf("%+v", lines)
		}
		return p
	}
	key := Key{PIV: b.piv[0]}
	untouched := func() {
		t.Helper()
		b.deliveries(0)
		if b.piv[0].commands != 0 {
			t.Fatal("the key was used")
		}
	}

	// The first confirmation doesn't count for the second request.
	b.want(b.Execute(review(), oldConsent, key, pin(thePIN), &Cancel{}), "stale")
	untouched()
	// Closing the second screen, or cancelling right after agreeing, doesn't reach the key.
	b.Dismiss(review())
	if b.Status(second) != "cancelled" {
		t.Error(b.Status(second))
	}
	p, cancel := review(), &Cancel{}
	cancel.Cancel()
	b.want(b.Execute(p, p.Consent(), key, pin(thePIN), cancel), ErrCancelled)
	untouched()
	// With its own confirmation and PIN it runs, and the key asks for no touch.
	p = review()
	b.want(b.Execute(p, p.Consent(), key, pin(thePIN), &Cancel{}), nil)
	b.counts(2, 2)
	b.deliveries(1)
	if b.piv[0].touches != 1 || unseal(b.service.delivered[0].(Sealed).Sealed, b.secrets.other) != hidden {
		t.Error("not the second request's result")
	}
}

func TestFIDOWorksWithTheOlderPINProtocol(t *testing.T) {
	t.Parallel()
	for _, v := range vias {
		b := newBench(t, approve, v)
		b.fido[0].protocol = 1
		b.want(b.run(0, 0, "0000"), WrongPIN(FIDO2PIN, 7))
		b.want(b.run(0, 0, thePIN), nil)
	}
}

// bySystem approves through a system that asks for the PIN itself, as Windows does.
func (b *bench) bySystem(enrolled, connected int) error {
	p, err := b.Prepare(req1, enrolled)
	if err != nil {
		return err
	}
	cancel := &Cancel{}
	b.fido[connected].cancel = cancel
	return b.Execute(p, p.Consent(), Key{System: system{b.fido[connected]}}, pin(""), cancel)
}

func TestTheSystemMayAskForThePINOfAnApproval(t *testing.T) {
	t.Parallel()
	b := newBench(t, approve, byUSB)
	b.want(b.bySystem(0, 1), ErrWrongKey)
	b.touch(cancelled)
	b.want(b.bySystem(0, 0), ErrCancelled)
	b.touch(timesOut)
	b.want(b.bySystem(0, 0), ErrTouchTimeout)
	b.deliveries(0)
	b.touch(given)
	b.want(b.bySystem(0, 0), nil)
	b.deliveries(1)
	b.want(b.bySystem(0, 0), ErrAlreadyDone)
	b.counts(0, 1)

	// The answer has to pass the same check as over CTAP2.
	b = newBench(t, approve, byUSB)
	b.fido[0].skipsVerification = true
	b.want(b.bySystem(0, 0), "rejected")

	// A lost answer is never asked for again.
	b = newBench(t, approve, byUSB)
	b.touch(removed)
	b.want(b.bySystem(0, 0), ErrOutcomeUnknown)
	b.touch(given)
	b.want(b.bySystem(0, 0), ErrOutcomeUnknown)
	b.counts(0, 1)

	// It only stands for FIDO2.
	for _, w := range []what{sign, unlock} {
		b := newBench(t, w, byUSB)
		b.want(b.bySystem(0, 0), "unsupported")
		b.counts(0, 0)
	}
}

func TestAKeyNeverGetsAnEmptyPIN(t *testing.T) {
	t.Parallel()
	each(t, func(b *bench) {
		b.want(b.run(0, 0, ""), "rejected")
		p := get(b.Prepare(req1, 0))
		b.want(b.Execute(p, p.Consent(), Key{PIV: b.piv[0]}, nil, &Cancel{}), "rejected")
		b.counts(0, 0)
	})
}

func TestThePINIsOverwritten(t *testing.T) {
	t.Parallel()
	each(t, func(b *bench) {
		typed := []byte(thePIN)
		p := get(b.Prepare(req1, 0))
		key := Key{PIV: b.piv[0]}
		if b.what == approve {
			key = Key{FIDO: get(OpenCTAPHID(&hid{key: b.fido[0]}))}
		}
		b.want(b.Execute(p, p.Consent(), key, NewPIN(typed), &Cancel{}), nil)
		if !bytes.Equal(typed, make([]byte, len(typed))) {
			t.Error("the PIN is still in memory")
		}
	})
}

func TestAnApprovalNeedsThePINTheTouchAndAFreshCounter(t *testing.T) {
	t.Parallel()
	for _, breaks := range []func(*virtualFIDO){
		func(v *virtualFIDO) { v.skipsVerification = true },
		func(v *virtualFIDO) { v.count = 2 },                                       // a copy of the key that is behind the original
		func(v *virtualFIDO) { v.credential = newVirtualFIDO("three").credential }, // another key with the same credential ID
	} {
		b := newBench(t, approve, byUSB)
		breaks(b.fido[0])
		b.want(b.run(0, 0, thePIN), "rejected")
		b.deliveries(0)
	}
}

func fingerprint(text string) string { return Fingerprint([]byte(text)) }

func TestAFingerprintIsInGroupsOfFour(t *testing.T) {
	const want = "SHA-256 ba78 16bf 8f01 cfea 4141 40de 5dae 2223 b003 61a3 9617 7a9c b410 ff61 f200 15ad"
	if got := fingerprint("abc"); got != want {
		t.Errorf("%q", got)
	}
}

func TestTheReviewShowsTheCheckedContent(t *testing.T) {
	t.Parallel()
	shown := func(b *bench) string {
		r := get(b.Prepare(req1, 0)).Review()
		if !slices.Equal(r.Keys, []string{"Key one", "Key two"}) {
			t.Errorf("%q", r.Keys)
		}
		var out strings.Builder
		for _, l := range r.Lines {
			fmt.Fprintf(&out, "%s: %s\n", l.Name, l.Value)
		}
		return out.String()
	}
	contains := func(text string, parts ...string) {
		t.Helper()
		for _, p := range parts {
			if !strings.Contains(text, p) {
				t.Errorf("no %q in:\n%s", p, text)
			}
		}
	}
	contains(shown(newBench(t, sign, byCard)), "Certificate for: CN=Synthetic Online CA,O=WorkFort Tests\n", "Signed by: CN=Synthetic Offline CA 0,O=WorkFort Tests\n",
		"synthetic-host", "tester@test.invalid", "no further CAs", "only agents.test.invalid", "Valid from: 2027-01-15T07:59:30Z\n", "Fingerprint: SHA-256 ")
	b := newBench(t, unlock, byCard)
	text := shown(b)
	// Short enough to read, and the fingerprint tells recipients apart.
	contains(text, "db → password", "age1pq1", fingerprint(b.secrets.sops.Recipient))
	for _, never := range []string{hidden, another, b.secrets.sops.Recipient} {
		if strings.Contains(text, never) {
			t.Errorf("%q is shown", never)
		}
	}
	for line := range strings.Lines(text) {
		if utf8.RuneCountInString(line) > 120 {
			t.Errorf("too long: %s", line)
		}
	}
	b = newBench(t, approve, byCard)
	b.service.binding.Target = "safe\u202etsoh\n"
	contains(shown(b), "safe⟨U+202E⟩tsoh⟨U+000A⟩")
}

// TestCertificatesThatDifferFromTheProfileAreRefused: every way they can.
func TestCertificatesThatDifferFromTheProfileAreRefused(t *testing.T) {
	t.Parallel()
	b := newBench(t, sign, byCard)
	good := b.pki.tbs(0, b.piv[0].signPoint())
	csr := b.pki.csr(b.pki.subjectKey)
	first, second := b.piv[0].signKey("Key one"), b.piv[1].signKey("Key two")
	choices := b.service.binding.Operation.(SignCertificate).Choices
	refused := func(name string, r CertificateRequest) {
		t.Helper()
		r.Profile = "synthetic-online-ca"
		choices[0] = r
		var e Error
		if err := b.run(0, 0, thePIN); !errors.As(err, &e) || e.Code != "rejected" {
			t.Errorf("%s: %v", name, err)
		}
		if b.piv[0].commands != 0 {
			t.Fatalf("%s: the key was used", name)
		}
	}
	extra := func(e []byte) func(*tbs) { return func(t *tbs) { t.extensions = append(t.extensions, e) } }
	set := func(i int, e []byte) func(*tbs) { return func(t *tbs) { t.extensions[i] = e } }
	for name, change := range map[string]func(*tbs){
		"subject":             func(t *tbs) { t.subject = name("Someone else", "") },
		"issuer":              func(t *tbs) { t.issuer = name("Synthetic Root", tests) },
		"public key":          func(t *tbs) { t.publicKey[len(t.publicKey)-1] ^= 1 },
		"too long":            func(t *tbs) { t.until += 60 },
		"not yet valid":       func(t *tbs) { t.from = now + 3600 },
		"expired":             func(t *tbs) { t.from, t.until = now-2*day, now-day },
		"short serial number": func(t *tbs) { t.serial = []byte{1} },
		"negative serial":     func(t *tbs) { t.serial[0] = 0x91 },
		"padded serial":       func(t *tbs) { t.serial = append([]byte{0}, t.serial...) },
		"path length":         set(0, constraints(1)),
		"no path length":      set(0, constraints(-1)),
		"key usage":           set(1, ext(15, true, []byte{0x03, 0x02, 0x01, 0x86})),
		"usage not critical":  set(1, ext(15, false, []byte{0x03, 0x02, 0x01, 0x06})),
		"issuer's key ID":     set(3, ext(35, false, ber(0x30, ber(0x80, bytes.Repeat([]byte{7}, 20))))),
		"name limits":         set(4, ext(30, true, limits("test.invalid"))),
		"no name limits":      func(t *tbs) { t.extensions = t.extensions[:4] },
		"no extensions":       func(t *tbs) { t.extensions = nil },
		"twice":               extra(constraints(0)),
		"other names":         extra(ext(17, false, ber(0x30, ber(0x82, []byte("x.invalid"))))),
		"unknown":             extra(ext(99, false, []byte{0x05, 0x00})),
		"unknown, critical":   extra(ext(99, true, []byte{0x05, 0x00})),
		"unknown, elsewhere":  extra(ber(0x30, concat([]byte{0x06, 0x03, 0x2a, 0x03, 0x04}, ber(0x04, []byte{0x05, 0x00})))),
		"spelled-out default": set(2, ber(0x30, concat([]byte{0x06, 0x03, 0x55, 0x1d, 14, 0x01, 0x01, 0x00}, ber(0x04, ber(0x04, make([]byte, 20)))))),
	} {
		serial := good
		serial.serial = slices.Clone(good.serial)
		refused(name, CertificateRequest{Key: first, CSR: csr, TBS: serial.with(change)})
	}
	refused("trailing data", CertificateRequest{Key: first, CSR: csr, TBS: append(good.der(), 0)})
	refused("no proof of possession", CertificateRequest{Key: first, CSR: b.pki.csr(p384()), TBS: good.der()})
	refused("CSR instead of a certificate", CertificateRequest{Key: first, CSR: csr, TBS: csr})
	refused("a key of another issuer", CertificateRequest{Key: second, CSR: csr, TBS: good.der()})
	choices[0] = CertificateRequest{Profile: "synthetic-online-ca", Key: first, CSR: csr, TBS: good.der()}
	b.want(b.run(0, 0, thePIN), nil)
}

// TestAPinnedIssuerHasToBeAValidCA: the pinned certificates are checked too.
func TestAPinnedIssuerHasToBeAValidCA(t *testing.T) {
	t.Parallel()
	for name, change := range map[string]func(*tbs){
		"expired":     func(t *tbs) { t.until = now },
		"no room":     func(t *tbs) { t.extensions[0] = constraints(0) },
		"can't sign":  func(t *tbs) { t.extensions[1] = ext(15, true, []byte{0x03, 0x02, 0x01, 0x02}) },
		"ends before": func(t *tbs) { t.until = now + day },
	} {
		b := newBench(t, sign, byCard)
		rootKey, rootName := p384(), issuerName(9)
		rootSPKI := spki(get(rootKey.PublicKey.Bytes()))
		issue := func(change func(*tbs)) {
			b.pki.profile.Root = signDER(ca(rootName, rootName, rootSPKI, rootSPKI, 2).der(), rootKey)
			b.pki.profile.Issuers[0] = signDER(ca(issuerName(0), rootName, spki(b.piv[0].signPoint()), rootSPKI, 1).with(change), rootKey)
			b.restart()
		}
		issue(change)
		b.want(b.run(0, 0, thePIN), "rejected")
		// Signed by someone else than the root.
		issue(func(*tbs) {})
		good := b.pki.profile.Root
		b.pki.profile.Root = signDER(ca(rootName, rootName, rootSPKI, rootSPKI, 2).der(), p384())
		b.restart()
		b.want(b.run(0, 0, thePIN), "rejected")
		if b.piv[0].commands != 0 {
			t.Errorf("%s: the key was used", name)
		}
		b.pki.profile.Root = good
		b.restart()
		b.want(b.run(0, 0, thePIN), nil)
	}
}

// TestAReplacedSigningKeyIsRefused: the card holds another key than the certificate's issuer.
func TestAReplacedSigningKeyIsRefused(t *testing.T) {
	t.Parallel()
	b := newBench(t, sign, byCard)
	b.piv[0].sign = p384()
	b.want(b.run(0, 0, thePIN), ErrWrongKey)
	b.counts(0, 0)
}

func TestUnlockRequestsAreCheckedBeforeTheKeyIsUsed(t *testing.T) {
	t.Parallel()
	for i, change := range []func(*SecretUnlock, []PIVKey){
		func(u *SecretUnlock, _ []PIVKey) {
			u.Recipient = get(age.GenerateHybridIdentity()).Recipient().String()
		},
		func(u *SecretUnlock, _ []PIVKey) { u.Format = "unknown" },
		func(u *SecretUnlock, _ []PIVKey) { u.Selector = nil },
		func(u *SecretUnlock, _ []PIVKey) { u.WrappedIdentity = u.WrappedIdentity[:20] },
		func(_ *SecretUnlock, k []PIVKey) { k[0].Slot = 0x9c },
		func(_ *SecretUnlock, k []PIVKey) { k[0].Slot = 0x9b },
		func(_ *SecretUnlock, k []PIVKey) { k[0].PublicKey = k[0].PublicKey[:33] },
		func(u *SecretUnlock, k []PIVKey) { u.WrappedIdentity = wrap("x", k[1].PublicKey) },
	} {
		b := newBench(t, unlock, byCard)
		o := b.service.binding.Operation.(Unlock)
		change(&o.Unlock, o.Keys)
		b.service.binding.Operation = o
		if b.run(0, 0, thePIN) == nil || b.piv[0].commands != 0 {
			t.Errorf("%d was not refused before the key was used", i)
		}
	}
}

func TestBothDocumentFormatsGiveOnlyTheSelectedSecret(t *testing.T) {
	t.Parallel()
	for _, x := range []struct {
		selector []string
		found    bool
	}{{[]string{"db", "password"}, true}, {[]string{"db"}, false}, {[]string{"db", "missing"}, false}} {
		for _, asJSON := range []bool{true, false} {
			b := newBench(t, unlock, byCard)
			wanted := b.secrets.sops
			if asJSON {
				wanted = b.secrets.ageJSON
			}
			wanted.Selector = x.selector
			o := b.service.binding.Operation.(Unlock)
			o.Unlock = wanted
			b.service.binding.Operation = o
			err := b.run(0, 0, thePIN)
			if !x.found {
				b.want(err, "rejected")
				b.deliveries(0)
				continue
			}
			b.want(err, nil)
			b.deliveries(1)
			if got := unseal(b.service.delivered[0].(Sealed).Sealed, b.secrets.recipient); got != hidden {
				t.Errorf("got %q", got)
			}
		}
	}
}

func TestAgeJSONReadsTextsAsTheyAre(t *testing.T) {
	t.Parallel()
	for document, want := range map[string]string{
		`{"a":"x\"\\\/\b\f\n\r\t"}`:     "x\"\\/\b\f\n\r\t",
		`{"a": "\u00e9\ud83d\udd11é" }`: "é🔑é",
		`{"a":""}`:                      "",
		`{"a":"\ud83d"}`:                "refused",
		`{"a":"\ud83dx\udd11"}`:         "refused",
		`{"a":7}`:                       "refused",
		`{"a":null}`:                    "refused",
		`{"A":"x"}`:                     "refused",
		`{"a":"x"} {}`:                  "refused",
		`["a"]`:                         "refused",
		"{\"a\":\"\xff\"}":              "refused",
	} {
		got, err := AgeJSON{}.Select(nil, []string{"a"}, func([]byte) ([]byte, error) { return []byte(document), nil })
		if err != nil {
			got = []byte("refused")
		}
		if string(got) != want {
			t.Errorf("%s: %q, want %q", document, got, want)
		}
	}
}

// TestOnlyAnOpaqueIDGetsIn: web content can pass in an ID, and nothing that looks like
// anything else.
func TestOnlyAnOpaqueIDGetsIn(t *testing.T) {
	t.Parallel()
	for _, bad := range []string{"", "https://x.invalid/a", "00 A4 04 00", "slot:83", "../req", "a/b", `{"slot":131}`, "req\n1", "é", strings.Repeat("a", 65)} {
		if _, err := ParseRequestID(bad); err == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
	b := newBench(t, sign, byCard)
	// An ID that would be a valid command is still only looked up.
	_, err := b.Prepare(get(ParseRequestID("00A4040005A000000308")), 0)
	b.want(err, "stale")
	b.service.binding.RequestID = ""
	_, err = b.Prepare(RequestID{}, 0)
	b.want(err, "stale")
	// Asking for the status starts nothing.
	fetches := b.service.fetches
	b.Status(req1)
	if b.service.fetches != fetches {
		t.Error("the status was fetched")
	}
	for _, key := range []int{-1, 2} {
		if _, err := b.Prepare(req1, key); err == nil {
			t.Errorf("key %d was accepted", key)
		}
	}
}

func TestNothingRunsUntilAServiceIsConnected(t *testing.T) {
	t.Parallel()
	c := New(NotConnected{}, get(OpenFileJournal(t.TempDir())), SystemClock, Pinned{})
	if s := c.Status(req1); s != StatusNone {
		t.Error(s)
	}
	if _, err := c.Prepare(req1, 0); err != Service("this fort has no hardware-key requests yet") {
		t.Error(err)
	}
	if s := c.Status(req1); s != "service" {
		t.Error(s)
	}
}

func TestNothingSecretIsWrittenOrPrinted(t *testing.T) {
	t.Parallel()
	each(t, func(b *bench) {
		b.touch(removed)
		p := pin(thePIN)
		seen := fmt.Sprintf("%v %+v %v %+v %#v %s %x %q", b.run(0, 0, thePIN), b.Status(req1), p, p, p, p, p, p)
		check(filepath.WalkDir(b.folder, func(path string, d fs.DirEntry, err error) error {
			if err == nil && !d.IsDir() {
				seen += path + string(get(os.ReadFile(path)))
			}
			return err
		}))
		for _, secret := range []string{thePIN, fmt.Sprintf("%x", thePIN), hidden, another, b.secrets.identity} {
			if strings.Contains(seen, secret) {
				t.Errorf("a secret is in %q", seen)
			}
		}
	})
}

type echo struct{}

func (echo) Transmit(apdu []byte) ([]byte, error) { return bytes.Clone(apdu), nil }

// TestUSBAnswersMayFillTheirLastPacket: then an empty one follows.
func TestUSBAnswersMayFillTheirLastPacket(t *testing.T) {
	t.Parallel()
	pipe := &usb{key: echo{}}
	card := get(OpenCCID(pipe))
	for _, n := range []int{53, 54, 55, 118, 119, 200} {
		data := bytes.Repeat([]byte{byte(n)}, n)
		if got := get(card.Transmit(data)); !bytes.Equal(got, data) {
			t.Errorf("%d bytes: got %d", n, len(got))
		}
	}
	if pipe.emptyPackets != 2 {
		t.Errorf("%d empty packets", pipe.emptyPackets)
	}
}

// TestTheDigestIsTheRustCratesDigest: the verifier and both apps have to agree. The
// values come from the Rust crate that was before it.
func TestTheDigestIsTheRustCratesDigest(t *testing.T) {
	t.Parallel()
	odd := "a\"b\\c\n\r\t\b\f\x01\x7f<&>é\u2028🔑"
	key := PIVKey{Label: "Key one", Serial: 1001, Slot: 0x83, PublicKey: []byte{4, 0, 255}}
	approval := Approval{Action: odd, Challenge: [32]byte(bytes.Repeat([]byte{7}, 32))}
	for _, x := range []struct {
		o            Operation
		digest, hash string
	}{
		{Approve{approval, []FIDOKey{{odd, []byte{1, 2, 3}, []byte{4, 5}, 10}}},
			"8aca22404cb0f4cc7f0b8214cdae4289234f4a6186573fa718994d8b8fcd7b01", "40ddd745ad001ac5c003f89f2caa04bb97588e2ef7b5f98436e1c24ed13ff11b"},
		{SignCertificate{[]CertificateRequest{{Profile: "p", Key: key, CSR: []byte{48, 0}}}},
			"4cabb5f878dcaf3fa22cf81b41b43f14245ef196f053b454f315beefcc0f2113", "0a223fb60b71e87cbfb46f5a19c223235f901110877c7275064ded6b9fa70dd1"},
		{Unlock{SecretUnlock{"d.json", []byte{9}, []byte{8, 7}, "age-json", []string{"db", "password"}, "age1x"}, []PIVKey{key, key}},
			"eba578ab7cfd99d46147c2730fc7d5cf2dd6166bd9a256c635eba2488eb96a90", "3b38b99a9aa793da811e1bd06f2192c22ee59265fa6cb7a2e6729b4eadd110fc"},
	} {
		b := Binding{RequestID: "req_1", Revision: 3, IssuedAt: 1799999990, ExpiresAt: 1800000300, Identity: "tester@test.invalid", Target: odd, Operation: x.o}
		digest := get(b.Digest())
		if got := fmt.Sprintf("%x", digest); got != x.digest {
			t.Errorf("%T: digest %s", x.o, got)
		}
		if got := fmt.Sprintf("%x", ClientDataHash(digest, approval)); got != x.hash {
			t.Errorf("%T: hash %s", x.o, got)
		}
	}
	b := Binding{Target: "\xff", Operation: Approve{}}
	if _, err := b.Digest(); err == nil {
		t.Error("text that isn't UTF-8 was accepted")
	}
}

// silent answers nothing but keepalives, and only if it is told to.
type silent struct {
	hid
	keepalive atomic.Bool
	cancels   int
}

func (s *silent) Write(r *Report) error {
	switch r[4] {
	case 0x90:
		return nil
	case 0x91:
		s.cancels++
	}
	return s.hid.Write(r)
}

func (s *silent) Read(r *Report) (bool, error) {
	if got, err := s.hid.Read(r); got || err != nil {
		return got, err
	}
	time.Sleep(100 * time.Millisecond)
	if s.keepalive.Load() {
		*r = Report{1, 2, 3, 4, 0xbb, 0, 1, 2}
		return true, nil
	}
	return false, nil
}

// TestASilentKeyIsGivenUp, but not one that says it waits for a touch, for a minute.
func TestASilentKeyIsGivenUp(t *testing.T) {
	for _, x := range []struct {
		name              string
		keepalive, cancel bool
		after             time.Duration
		want              error
		cancels           int
	}{
		{"silent", false, false, 3 * time.Second, Device(0), 0},
		{"waiting", true, false, time.Minute, ErrTouchTimeout, 1},
		{"silent after a cancel", true, true, 13 * time.Second, Device(0), 1},
	} {
		t.Run(x.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := &silent{}
				s.keepalive.Store(x.keepalive)
				key := get(OpenCTAPHID(s))
				cancel := &Cancel{}
				start := time.Now()
				if x.cancel {
					time.AfterFunc(10*time.Second+time.Millisecond, func() { // not at the same instant as a report
						cancel.Cancel()
						s.keepalive.Store(false)
					})
				}
				_, err := key.Exchange([]byte{0x04}, cancel)
				if took := time.Since(start); err != x.want || took < x.after || took > x.after+time.Second || s.cancels != x.cancels {
					t.Errorf("%v after %s with %d cancels", err, took, s.cancels)
				}
			})
		})
	}
}
