// SPDX-License-Identifier: Apache-2.0

//go:build cgo

package device

/*
#cgo LDFLAGS: -framework CoreFoundation -framework IOKit
#include "hid_darwin.h"
*/
import "C"

import "github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"

// ioHID is a FIDO key on USB through IOKit. macOS lets every program of the person at
// the machine use them. ASAuthorization can't stand in: it only takes RP IDs that are
// domain names tied to the app. It stays on the thread that opened it: see With.
type ioHID struct{ c *C.hk_hid }

func openHID() (*ioHID, error) {
	h := &ioHID{}
	switch C.hk_hid_open(&h.c) {
	case C.HK_HID_OK:
		return h, nil
	case C.HK_HID_NONE:
		return nil, hardwarekey.ErrNoDevice
	case C.HK_HID_SEVERAL:
		return nil, errSeveral
	case C.HK_HID_NOT_PERMITTED:
		return nil, hardwarekey.ErrNoPermission
	case C.HK_HID_IN_USE:
		return nil, errInUse
	case C.HK_HID_NO_SERVICE:
		return nil, hardwarekey.Unsupported("the system's HID service")
	}
	return nil, hardwarekey.ErrRemoved
}

func (h *ioHID) Close() { C.hk_hid_close(h.c) }

func (h *ioHID) Write(report *hardwarekey.Report) error {
	if C.hk_hid_write(h.c, (*C.uint8_t)(&report[0])) == 0 {
		return hardwarekey.ErrRemoved
	}
	return nil
}

func (h *ioHID) Read(report *hardwarekey.Report) (bool, error) {
	switch C.hk_hid_read(h.c, (*C.uint8_t)(&report[0])) {
	case 1:
		return true, nil
	case 0:
		return false, nil
	}
	return false, hardwarekey.ErrRemoved
}
