// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import (
	"fmt"
	"sync/atomic"
)

// Cancel is set from the native screen, and read between and during steps with the
// key. The zero value is ready.
type Cancel struct{ set atomic.Bool }

func (c *Cancel) Cancel()         { c.set.Store(true) }
func (c *Cancel) Cancelled() bool { return c.set.Load() }

// Check returns [ErrCancelled] once it is set.
func (c *Cancel) Check() error {
	if c.Cancelled() {
		return ErrCancelled
	}
	return nil
}

// APDUTransport is a smart card connection: PC/SC, or [CCID]. Answers include the two
// status bytes and are the caller's, which overwrites them. Whenever it isn't sure
// that a command didn't reach the key, it returns [ErrRemoved].
type APDUTransport interface {
	Transmit(apdu []byte) ([]byte, error)
}

// CTAPTransport is a CTAP2 connection: [CTAPHID] or [NFCCTAP].
type CTAPTransport interface {
	// Exchange sends one CTAP2 command and returns its answer, status byte first.
	Exchange(request []byte, cancel *Cancel) ([]byte, error)
}

// SystemFIDO is a system that keeps FIDO keys to itself and asks for PIN and touch in
// a window of its own: Windows.
type SystemFIDO interface {
	// Assert gets one assertion for [RPID] by exactly this credential, with PIN and
	// touch, over the SHA-256 hash of clientData.
	Assert(credentialID, clientData []byte, cancel *Cancel) (Assertion, error)
}

// Key is the connected key, by the interface that the operation needs. Exactly one
// field is set.
type Key struct {
	PIV  APDUTransport
	FIDO CTAPTransport
	// System takes no PIN from the app.
	System SystemFIDO
}

// PIN as typed. It is overwritten after its one attempt.
type PIN struct{ bytes []byte }

// NewPIN takes over typed, which the caller must not use any more.
func NewPIN(typed []byte) *PIN { return &PIN{typed} }

// Wipe overwrites it.
func (p *PIN) Wipe() {
	if p != nil {
		clear(p.bytes)
		p.bytes = nil
	}
}

func (p *PIN) empty() bool { return p == nil || len(p.bytes) == 0 }

// Format keeps the PIN out of every log, whatever the verb.
func (p *PIN) Format(f fmt.State, _ rune) { fmt.Fprint(f, "PIN(..)") }
