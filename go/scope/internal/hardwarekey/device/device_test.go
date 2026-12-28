// SPDX-License-Identifier: Apache-2.0

package device

import (
	"errors"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

func TestPicksTheOnlyYubiKey(t *testing.T) {
	const key, other = "Yubico YubiKey OTP+FIDO+CCID 00 00", "Generic Smart Card Reader 00 00"
	for list, want := range map[string]error{
		"":                                hardwarekey.ErrNoDevice,
		other + "\x00\x00":                hardwarekey.ErrNoDevice,
		other + "\x00" + key + "\x00\x00": nil,
		key + "\x00" + key + " 2\x00\x00": errSeveral,
	} {
		got, err := yubiKey(readerNames(list))
		if err != want || err == nil && got != key {
			t.Errorf("%q: %q, %v", list, got, err)
		}
	}
}

// TestSaysWhatIsMissing goes through the real system. It holds with and without the
// smart card service, and with and without a key: it asks the key for nothing.
func TestSaysWhatIsMissing(t *testing.T) {
	for _, fido := range []bool{false, true} {
		err := With(fido, 0, func(hardwarekey.Key) error { return nil })
		var e hardwarekey.Error
		if err != nil && !errors.As(err, &e) {
			t.Errorf("%v", err)
		}
		switch t.Logf("fido %v: %v", fido, err); e.Code {
		case "", "unsupported", "no_device", "no_permission":
		default:
			t.Errorf("%v", err)
		}
	}
}
