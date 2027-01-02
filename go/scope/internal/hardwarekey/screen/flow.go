// SPDX-License-Identifier: Apache-2.0

// Package screen shows hardware-key requests on native screens, without a web view: GTK
// on Linux, AppKit on macOS, Win32 on Windows. The native code needs the build tag
// "desktop".
//
// This file has the steps of one request: show it, wait for the key, say how it ended.
// The screens only draw and report what the person did.
package screen

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

const (
	keyLabel = "Hardware key"
	// In place of the PIN field if the system asks for the PIN.
	systemPIN = "Windows asks for it in the next step"

	touchText       = "If your hardware key blinks, touch it."
	systemTouchText = "Windows now asks for your hardware key, its FIDO2 PIN and a touch."
	keepText        = "Keep it plugged in until this closes. To stop a key that is already blinking, wait or unplug it."

	waitTitle   = "Using your key"
	reportTitle = "Hardware key"
)

// Step is what a request is doing while the person can only wait, or has to touch the key.
type Step struct {
	Text string
	// Working: the computer or the network is busy, so a bar moves below the text. Without
	// it, it is the person's turn.
	Working bool
	Note    string // below that
}

const workingNote = "This can take a few minutes."

var (
	gettingReady = Step{Text: "Getting the certificates ready…", Working: true, Note: workingNote}
	uploading    = Step{Text: "Uploading the signed certificates…", Working: true, Note: workingNote}
)

// otherPIN is the line below the PIN field. Many people have both PINs, and a wrong one
// uses up a try.
func otherPIN(asked hardwarekey.PINKind) string {
	if asked == hardwarekey.FIDO2PIN {
		return "Not the PIV PIN."
	}
	return "Not the FIDO2 PIN you use to sign in."
}

// Answer is what the person did with a review.
type Answer struct {
	Kind AnswerKind
	// PIN is empty if the system asks for it. Only with Agreed.
	PIN *hardwarekey.PIN
	// Key is another one of the review's keys. Only with OtherKey.
	Key int
}

type AnswerKind int

const (
	Closed AnswerKind = iota
	Agreed
	OtherKey
)

// Screen is a system's native windows. Its methods block, and are called on one
// goroutine, one after the other.
type Screen interface {
	// Ask shows all of the review as plain text, and the keys if it has any. asksPIN: with
	// a field for the review's PIN, and [otherPIN] below it. front: the person is already
	// busy with this request, so the window may take the keyboard. Otherwise someone may be
	// typing elsewhere.
	Ask(review hardwarekey.Review, asksPIN, front bool) Answer
	// Wait shows the step and a Cancel button until work is done. The window stays after
	// a cancel, because the key may still answer. work gets the native window (HWND), if
	// it has to be named to the system, or 0.
	Wait(step Step, cancel *hardwarekey.Cancel, work func(window uintptr))
	Report(text string, failed, front bool)
	// SystemAsksFIDOPIN: the system asks for the PIN of a FIDO2 key itself.
	SystemAsksFIDOPIN() bool
	// WithKey opens the connected key.
	WithKey(fido bool, window uintptr, work func(hardwarekey.Key) error) error
}

var open atomic.Bool

// Open: a request is on the screen.
func Open() bool { return open.Load() }

// Show shows a request and returns at once. One request at a time: another one is
// ignored, and can be opened again afterwards.
func Show(s Screen, c *hardwarekey.Ceremony, id hardwarekey.RequestID) {
	if !open.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer open.Store(false)
		run(s, c, id)
	}()
}

// RenewalPlan is a renewal as far as it could be checked without a hardware key, and
// before anyone signs in for it.
type RenewalPlan struct {
	// Keys may sign.
	Keys []hardwarekey.RenewalKey
	// NeedsKey: one of them has to be connected before it goes on.
	NeedsKey bool
	// Question is what the person has to agree to first, if it isn't nil.
	Question func(connected hardwarekey.RenewalKey) hardwarekey.Review
	// Start is called after that. Until then nothing has been sent to the issuer.
	Start func() (*hardwarekey.Renewal, error)
}

// Pinned is the plan for a renewal whose pins the person has agreed to before.
func Pinned(r *hardwarekey.Renewal) *RenewalPlan {
	return &RenewalPlan{Keys: r.Pins().Keys, NeedsKey: r.NeedsKey(), Start: func() (*hardwarekey.Renewal, error) { return r, nil }}
}

// RenewalEnd is what became of a renewal by the time its last window closed.
type RenewalEnd struct {
	// Signed: the key was used, and the issuer has all that it signed.
	Signed bool
	// Installed: the certificates are in use.
	Installed bool
}

// ShowRenewal is Show for the renewal of a fort's CA certificates. ended, if it isn't nil,
// is called after the last window, with the renewal if it got as far as that.
func ShowRenewal(s Screen, plan func(context.Context) (*RenewalPlan, error), ended func(*hardwarekey.Renewal, RenewalEnd)) {
	if !open.CompareAndSwap(false, true) {
		return
	}
	go func() {
		var r *hardwarekey.Renewal
		var end RenewalEnd
		defer func() {
			open.Store(false)
			if ended != nil {
				ended(r, end)
			}
		}()
		front := false
		if r = startRenewal(s, plan, &front); r != nil {
			end = runRenewal(s, r, front)
		}
	}()
}

// Confirm asks a question that needs no key, and waits for the answer. The button that
// agrees has the review's title. Not asked: a request is on the screen. None can open
// while the question is there.
func Confirm(s Screen, question hardwarekey.Review) (agreed, asked bool) {
	if !open.CompareAndSwap(false, true) {
		return false, false
	}
	defer open.Store(false)
	answer := s.Ask(question, false, true)
	answer.PIN.Wipe()
	return answer.Kind == Agreed, true
}

// cancelCheck is how soon a cancel ends a call to the fort or the issuer.
const cancelCheck = 100 * time.Millisecond

// wait shows a step while work runs. A cancel ends its context.
func wait(s Screen, step Step, work func(ctx context.Context, window uintptr)) {
	cancel := &hardwarekey.Cancel{}
	s.Wait(step, cancel, func(window uintptr) {
		ctx, stop := context.WithCancel(context.Background())
		defer stop()
		go func() {
			tick := time.NewTicker(cancelCheck)
			defer tick.Stop()
			for !cancel.Cancelled() {
				select {
				case <-ctx.Done():
					return
				case <-tick.C:
				}
			}
			stop()
		}()
		work(ctx, window)
	})
}

// startRenewal checks the plan, then the key, and asks the person if it has to. nil: it
// ended here.
func startRenewal(s Screen, find func(context.Context) (*RenewalPlan, error), front *bool) *hardwarekey.Renewal {
	var plan *RenewalPlan
	var key hardwarekey.RenewalKey
	var err error
	wait(s, gettingReady, func(ctx context.Context, window uintptr) {
		if plan, err = find(ctx); err != nil || !plan.NeedsKey {
			return
		}
		if ctx.Err() != nil {
			err = hardwarekey.ErrCancelled
			return
		}
		err = s.WithKey(false, window, func(k hardwarekey.Key) (err error) {
			key, err = hardwarekey.FindRenewalKey(k.PIV, plan.Keys)
			return err
		})
	})
	if err != nil {
		var keys []hardwarekey.RenewalKey
		if plan != nil {
			keys = plan.Keys
		}
		reportRenewal(s, err, keys, *front)
		return nil
	}
	if plan.Question != nil {
		answer := s.Ask(plan.Question(key), false, *front)
		answer.PIN.Wipe()
		if answer.Kind != Agreed {
			return nil
		}
		*front = true
	}
	r, err := plan.Start()
	if err != nil {
		reportRenewal(s, err, plan.Keys, *front)
		return nil
	}
	return r
}

// runRenewal shows one certificate after the other. Each has its own review, PIN and touch.
// Nobody waits here for the install: it goes on without a window.
func runRenewal(s Screen, r *hardwarekey.Renewal, front bool) (end RenewalEnd) {
	used := false
	for ; ; front = true {
		step := gettingReady
		if !r.NeedsKey() && !r.Installing() {
			step = uploading
		}
		var entry hardwarekey.RequestID
		var done bool
		var err error
		wait(s, step, func(ctx context.Context, _ uintptr) { entry, done, err = r.Next(ctx) })
		if err != nil || done {
			installing := errors.Is(err, hardwarekey.ErrInstalling) || errors.Is(err, hardwarekey.ErrUploaded)
			end.Installed = done
			end.Signed = used && (done || installing || errors.Is(err, hardwarekey.ErrPartialInstall))
			if !done && !(installing && r.Installing()) {
				reportRenewal(s, err, nil, front)
			}
			return end
		}
		touch := "If your YubiKey blinks, touch it."
		if n, of := r.Position(entry); of > 1 {
			touch += fmt.Sprintf("\nCertificate %d of %d", n, of)
		}
		signed, err := carryOut(s, r.Ceremony(), entry, touch, &front)
		if err != nil {
			reportRenewal(s, err, r.ExpectedKeys(), true)
		}
		if !signed {
			return end
		}
		used = true
	}
}

const noYubiKey = "No YubiKey found. Plug in your YubiKey, then try again."

// reportRenewal is report, with what to do about the key. keys are those that would do.
func reportRenewal(s Screen, err error, keys []hardwarekey.RenewalKey, front bool) {
	switch {
	case errors.Is(err, hardwarekey.ErrNoDevice):
		s.Report(noYubiKey, true, front)
	case errors.Is(err, hardwarekey.ErrWrongKey) && len(keys) > 0:
		s.Report(hardwarekey.WrongRenewalKey(keys), true, front)
	default:
		report(s, err, front)
	}
}

func run(s Screen, c *hardwarekey.Ceremony, id hardwarekey.RequestID) {
	front := false
	done, err := carryOut(s, c, id, touchText, &front)
	if done || err != nil {
		report(s, err, front)
	}
}

// carryOut shows a request and uses the key. Not done and no error: the person closed it.
// touch asks for the touch. front becomes true once the person is busy with it.
func carryOut(s Screen, c *hardwarekey.Ceremony, id hardwarekey.RequestID, touch string, front *bool) (done bool, err error) {
	key := 0
	for {
		prepared, err := c.Prepare(id, key)
		if err != nil {
			return false, err
		}
		bySystem := prepared.UsesFIDO() && s.SystemAsksFIDOPIN()
		answer := s.Ask(prepared.Review(), !bySystem, *front)
		switch answer.Kind {
		case OtherKey:
			key, *front = answer.Key, true
			continue
		case Closed:
			c.Dismiss(prepared)
			return false, nil
		}
		*front = true
		text := touch
		if bySystem {
			text = systemTouchText
		}
		consent, cancel := prepared.Consent(), &hardwarekey.Cancel{}
		// Holds if the work panics.
		err = hardwarekey.ErrOutcomeUnknown
		s.Wait(Step{Text: text, Note: keepText}, cancel, func(window uintptr) {
			defer answer.PIN.Wipe()
			defer func() {
				if recover() != nil { // what it says may be too much for a log
					slog.Error("using the hardware key failed unexpectedly")
				}
			}()
			err = s.WithKey(prepared.UsesFIDO(), window, func(k hardwarekey.Key) error {
				return c.Execute(prepared, consent, k, answer.PIN, cancel)
			})
		})
		c.Dismiss(prepared) // if no key could be opened
		return err == nil, err
	}
}

func report(s Screen, err error, front bool) {
	switch {
	case err == nil:
		s.Report("Done.", false, front)
	case !errors.Is(err, hardwarekey.ErrCancelled):
		s.Report(err.Error(), true, front)
	}
}
