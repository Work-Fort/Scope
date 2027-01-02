// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import "testing"

// A key has two PINs, so each message says which one it means.
func TestPINMessagesNameThePIN(t *testing.T) {
	t.Parallel()
	for _, x := range []struct {
		err        Error
		text, code string
	}{
		{WrongPIN(PIVPIN, 2), "Wrong PIV PIN. 2 tries left.", "wrong_pin"},
		{WrongPIN(PIVPIN, 1), "Wrong PIV PIN. 1 try left.", "wrong_pin"},
		{WrongPIN(PIVPIN, -1), "Wrong PIV PIN.", "wrong_pin"},
		{WrongPIN(FIDO2PIN, 7), "Wrong FIDO2 PIN. 7 tries left.", "wrong_pin"},
		{WrongPIN(FIDO2PIN, 1), "Wrong FIDO2 PIN. 1 try left.", "wrong_pin"},
		{WrongPIN(FIDO2PIN, 0), "Wrong FIDO2 PIN. 0 tries left.", "wrong_pin"},
		{WrongPIN(FIDO2PIN, -1), "Wrong FIDO2 PIN.", "wrong_pin"},
		{PINBlocked(PIVPIN), "The PIV PIN is blocked.", "pin_blocked"},
		{PINBlocked(FIDO2PIN), "The FIDO2 PIN is blocked.", "pin_blocked"},
	} {
		if got := x.err.Error(); got != x.text || x.err.Code != x.code {
			t.Errorf("%q (%s), want %q (%s)", got, x.err.Code, x.text, x.code)
		}
	}
}
