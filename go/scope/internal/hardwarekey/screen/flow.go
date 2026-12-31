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
	"log/slog"
	"sync/atomic"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

const (
	pinLabel = "PIN of the key"
	keyLabel = "Hardware key"
	// In place of the PIN field if the system asks for the PIN.
	systemPIN = "Windows asks for it in the next step"

	touchText       = "If your hardware key blinks, touch it."
	systemTouchText = "Windows now asks for your hardware key, its PIN and a touch."
	keepText        = "Keep it plugged in until this closes. To stop a key that is already blinking, wait or unplug it."

	renewalText = "Getting the certificates ready. Your browser may open to sign you in."

	waitTitle   = "Using your key"
	reportTitle = "Hardware key"
)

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
	// Ask shows all of the review as plain text, and the keys if it has any. asksPIN: with a PIN field. front: the
	// person is already busy with this request, so the window may take the keyboard.
	// Otherwise someone may be typing elsewhere.
	Ask(review hardwarekey.Review, asksPIN, front bool) Answer
	// Wait shows the text and a Cancel button until work is done. The window stays after
	// a cancel, because the key may still answer. work gets the native window (HWND), if
	// it has to be named to the system, or 0.
	Wait(text string, cancel *hardwarekey.Cancel, work func(window uintptr))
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

// ShowRenewal is Show for the renewal of a fort's CA certificates.
func ShowRenewal(s Screen, r *hardwarekey.Renewal) {
	if !open.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer open.Store(false)
		runRenewal(s, r)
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

// cancelCheck is how soon a cancel ends a call to the issuer.
const cancelCheck = 100 * time.Millisecond

// runRenewal shows one certificate after the other. Each has its own review, PIN and touch.
func runRenewal(s Screen, r *hardwarekey.Renewal) {
	for front := false; ; front = true {
		var entry hardwarekey.RequestID
		var done bool
		var err error
		cancel := &hardwarekey.Cancel{}
		s.Wait(renewalText, cancel, func(uintptr) {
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
			entry, done, err = r.Next(ctx)
		})
		if err != nil || done {
			report(s, err, front)
			return
		}
		signed, err := carryOut(s, r.Ceremony(), entry, &front)
		if err != nil {
			report(s, err, true)
		}
		if !signed {
			return
		}
	}
}

func run(s Screen, c *hardwarekey.Ceremony, id hardwarekey.RequestID) {
	front := false
	done, err := carryOut(s, c, id, &front)
	if done || err != nil {
		report(s, err, front)
	}
}

// carryOut shows a request and uses the key. Not done and no error: the person closed it.
// front becomes true once the person is busy with it.
func carryOut(s Screen, c *hardwarekey.Ceremony, id hardwarekey.RequestID, front *bool) (done bool, err error) {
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
		text := touchText
		if bySystem {
			text = systemTouchText
		}
		consent, cancel := prepared.Consent(), &hardwarekey.Cancel{}
		// Holds if the work panics.
		err = hardwarekey.ErrOutcomeUnknown
		s.Wait(text+"\n\n"+keepText, cancel, func(window uintptr) {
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
	case errors.Is(err, hardwarekey.ErrUploaded):
		s.Report(err.Error(), false, front)
	case !errors.Is(err, hardwarekey.ErrCancelled):
		s.Report(err.Error(), true, front)
	}
}
