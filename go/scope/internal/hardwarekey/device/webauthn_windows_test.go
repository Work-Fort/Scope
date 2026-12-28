// SPDX-License-Identifier: Apache-2.0

package device

import (
	"testing"
	"unsafe"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

func TestOnlyAClearAnswerSaysThatTheKeyDidNotSign(t *testing.T) {
	for code, want := range map[uint32]error{0: nil, 0x8009_0036: hardwarekey.ErrCancelled, 0x8007_05b4: hardwarekey.ErrTouchTimeout, 0x8000_ffff: hardwarekey.Device(0)} {
		if got := webAuthnError(code); got != want {
			t.Errorf("%#x: %v, want %v", code, got, want)
		}
	}
}

// TestTheStructuresAreWindows: the offsets that webauthn.h gives on 64-bit Windows.
func TestTheStructuresAreWindows(t *testing.T) {
	if unsafe.Sizeof(uintptr(0)) != 8 {
		t.Skip("the numbers are for 64 bits")
	}
	var c webAuthnCredential
	var o webAuthnOptions
	var a webAuthnAssertion
	for name, x := range map[string][2]uintptr{
		"client data":           {unsafe.Sizeof(webAuthnClientData{}), 24},
		"credential.transports": {unsafe.Offsetof(c.transports), 24},
		"credential list":       {unsafe.Sizeof(webAuthnCredentials{}), 16},
		"options.credentials":   {unsafe.Offsetof(o.credentials), 8},
		"options.attachment":    {unsafe.Offsetof(o.attachment), 40},
		"options.appID":         {unsafe.Offsetof(o.appID), 56},
		"options.cancellation":  {unsafe.Offsetof(o.cancellation), 72},
		"options.allowed":       {unsafe.Offsetof(o.allowed), 80},
		"assertion.signature":   {unsafe.Offsetof(a.signature), 24},
		"assertion.credential":  {unsafe.Offsetof(a.credential), 32},
	} {
		if x[0] != x[1] {
			t.Errorf("%s: %d, want %d", name, x[0], x[1])
		}
	}
}
