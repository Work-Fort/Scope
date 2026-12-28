// SPDX-License-Identifier: Apache-2.0

package device

import (
	"unsafe"

	"golang.org/x/sys/windows"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

var (
	winscard         = windows.NewLazySystemDLL("winscard.dll")
	procEstablish    = winscard.NewProc("SCardEstablishContext")
	procRelease      = winscard.NewProc("SCardReleaseContext")
	procListReaders  = winscard.NewProc("SCardListReadersW")
	procConnect      = winscard.NewProc("SCardConnectW")
	procDisconnect   = winscard.NewProc("SCardDisconnect")
	procTransmitCard = winscard.NewProc("SCardTransmit")
)

const (
	scopeUser      = 0
	shareExclusive = 1
	protocolT1     = 2
	resetCard      = 1
)

// card is a smart card through the system's PC/SC. It is held exclusively, and reset
// when closed, so the PIN doesn't stay accepted.
type card struct{ context, handle uintptr }

func openCard() (*card, error) {
	if winscard.Load() != nil {
		return nil, hardwarekey.Unsupported("smart cards on this version of Windows")
	}
	c := &card{}
	if code, _, _ := procEstablish.Call(scopeUser, 0, 0, uintptr(unsafe.Pointer(&c.context))); uint32(code) != 0 {
		return nil, openError(uint32(code))
	}
	if err := c.connect(); err != nil {
		procRelease.Call(c.context)
		return nil, err
	}
	return c, nil
}

func (c *card) connect() error {
	var n uint32
	if code, _, _ := procListReaders.Call(c.context, 0, 0, uintptr(unsafe.Pointer(&n))); uint32(code) != 0 {
		return openError(uint32(code))
	}
	if n == 0 || n > 1<<16 {
		return hardwarekey.ErrNoDevice
	}
	list := make([]uint16, n)
	if code, _, _ := procListReaders.Call(c.context, 0, uintptr(unsafe.Pointer(&list[0])), uintptr(unsafe.Pointer(&n))); uint32(code) != 0 {
		return openError(uint32(code))
	}
	var names []string
	for list = list[:min(int(n), len(list))]; len(list) > 0 && list[0] != 0; {
		name := windows.UTF16ToString(list)
		names = append(names, name)
		list = list[min(len(windows.StringToUTF16(name)), len(list)):]
	}
	reader, err := yubiKey(names)
	if err != nil {
		return err
	}
	name, err := windows.UTF16PtrFromString(reader)
	if err != nil {
		return hardwarekey.ErrNoDevice
	}
	var protocol uint32
	code, _, _ := procConnect.Call(c.context, uintptr(unsafe.Pointer(name)), shareExclusive, protocolT1, uintptr(unsafe.Pointer(&c.handle)), uintptr(unsafe.Pointer(&protocol)))
	if uint32(code) != 0 {
		return openError(uint32(code))
	}
	return nil
}

func (c *card) Transmit(apdu []byte) ([]byte, error) {
	if len(apdu) == 0 {
		return nil, errLost
	}
	request := struct{ protocol, length uint32 }{protocolT1, 8}
	answer := make([]byte, maxCardAnswer)
	n := uint32(len(answer))
	code, _, _ := procTransmitCard.Call(c.handle, uintptr(unsafe.Pointer(&request)), uintptr(unsafe.Pointer(&apdu[0])), uintptr(len(apdu)), 0,
		uintptr(unsafe.Pointer(&answer[0])), uintptr(unsafe.Pointer(&n)))
	if uint32(code) != 0 || int(n) > len(answer) {
		clear(answer)
		return nil, errLost
	}
	return answer[:n], nil
}

func (c *card) Close() {
	procDisconnect.Call(c.handle, resetCard)
	procRelease.Call(c.context)
}
