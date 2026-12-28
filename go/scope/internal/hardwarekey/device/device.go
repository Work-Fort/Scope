// SPDX-License-Identifier: Apache-2.0

// Package device opens the hardware key that is connected to this computer, through
// what the system offers: PC/SC for PIV; hidraw (Linux), IOKit (macOS) or webauthn.dll
// (Windows) for FIDO2.
//
// Exactly one key may be connected: with several, the person has to unplug the others.
package device

import (
	"runtime"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

// With opens the connected key for work and closes it afterwards. window is the native
// window (HWND) that Windows puts its own on top of, and 0 elsewhere.
func With(fido bool, window uintptr, work func(hardwarekey.Key) error) error {
	// IOKit's reports come to the thread that opened the key.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	if fido {
		return withFIDO(window, work)
	}
	card, err := openCard()
	if err != nil {
		return err
	}
	defer card.Close()
	return work(hardwarekey.Key{PIV: card})
}

var (
	errSeveral = hardwarekey.Unsupported("more than one key at a time")
	errInUse   = hardwarekey.Unsupported("the key is in use by another program")
)

const maxCardAnswer = 264

// yubiKey picks the only YubiKey among the smart card readers, by name.
func yubiKey(readers []string) (string, error) {
	found := ""
	for _, r := range readers {
		if !strings.Contains(strings.ToLower(r), "yubikey") {
			continue
		}
		if found != "" {
			return "", errSeveral
		}
		found = r
	}
	if found == "" {
		return "", hardwarekey.ErrNoDevice
	}
	return found, nil
}

// readerNames splits PC/SC's list of names, each ended by a zero byte.
func readerNames(list string) []string {
	return strings.FieldsFunc(list, func(r rune) bool { return r == 0 })
}

// openError explains why a card can't be opened, by PC/SC's code.
func openError(code uint32) error {
	switch code {
	case 0x8010_001d, 0x8010_001e:
		return hardwarekey.Unsupported("the smart card service is off")
	case 0x8010_002e, 0x8010_0009, 0x8010_000c:
		return hardwarekey.ErrNoDevice
	case 0x8010_000b:
		return errInUse
	case 0x8010_006a:
		return hardwarekey.ErrNoPermission
	}
	return hardwarekey.ErrRemoved
}

// Once a card is open, every failure to talk to it is ErrRemoved, whatever PC/SC says:
// the command may have reached the key, and then it must not be asked again.
var errLost = hardwarekey.ErrRemoved
