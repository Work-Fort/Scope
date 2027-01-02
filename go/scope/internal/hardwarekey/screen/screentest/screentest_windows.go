// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package screentest

import (
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32          = windows.NewLazySystemDLL("user32.dll")
	findWindow      = user32.NewProc("FindWindowW")
	findWindowEx    = user32.NewProc("FindWindowExW")
	getDlgItem      = user32.NewProc("GetDlgItem")
	getDlgCtrlID    = user32.NewProc("GetDlgCtrlID")
	isWindowEnabled = user32.NewProc("IsWindowEnabled")
	isWindowVisible = user32.NewProc("IsWindowVisible")
	sendMessage     = user32.NewProc("SendMessageW")
)

//go:uintptrescapes
func call(p *windows.LazyProc, args ...uintptr) uintptr {
	r, _, _ := p.Call(args...)
	return r
}

func wide(s string) *uint16 {
	p, _ := syscall.UTF16PtrFromString(s)
	return p
}

// The IDs of the controls in the window, and messages of winuser.h.
const (
	pinID, keysID                     = 100, 101
	wmSetText, wmClose, wmCommand     = 0x0C, 0x10, 0x111
	cbSetCurSel, cbnSelChange         = 0x14E, 1
	windowClassName, detailsClassName = "WorkFortHardwareKey", "WorkFortHardwareKeyDetails"
)

func do(title Window, what int, text string, number int) bool {
	w := call(findWindow, uintptr(unsafe.Pointer(wide(windowClassName))), uintptr(unsafe.Pointer(wide(string(title)))))
	if w == 0 || call(isWindowVisible, w) == 0 {
		return false
	}
	labelled := func(parent uintptr, class string) uintptr {
		return call(findWindowEx, parent, 0, uintptr(unsafe.Pointer(wide(class))), uintptr(unsafe.Pointer(wide(text))))
	}
	switch what {
	case isOpen:
		return true
	case shows:
		details := call(findWindowEx, w, 0, uintptr(unsafe.Pointer(wide(detailsClassName))), 0)
		return labelled(w, "STATIC") != 0 || details != 0 && labelled(details, "STATIC") != 0
	case isWorking:
		return call(findWindowEx, w, 0, uintptr(unsafe.Pointer(wide("msctls_progress32"))), 0) != 0
	case isEnabled:
		b := labelled(w, "BUTTON")
		return b != 0 && call(isWindowEnabled, b) != 0
	case click: // as the button does it
		b := labelled(w, "BUTTON")
		if b != 0 {
			call(sendMessage, w, wmCommand, call(getDlgCtrlID, b), b)
		}
		return b != 0
	case typePIN:
		pin := call(getDlgItem, w, pinID)
		call(sendMessage, pin, wmSetText, 0, uintptr(unsafe.Pointer(wide(text))))
		return pin != 0
	case choose:
		keys := call(getDlgItem, w, keysID)
		call(sendMessage, keys, cbSetCurSel, uintptr(number), 0)
		call(sendMessage, w, wmCommand, cbnSelChange<<16|keysID, keys)
		return keys != 0
	case closeWindow:
		call(sendMessage, w, wmClose, 0, 0)
		return true
	}
	return false
}

// Run runs f. The windows have threads of their own.
func Run(f func()) bool {
	f()
	return true
}
