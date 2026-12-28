// SPDX-License-Identifier: Apache-2.0

//go:build cgo && ((linux && !android) || darwin)

package device

/*
#cgo linux LDFLAGS: -ldl
#cgo darwin LDFLAGS: -framework PCSC
#include <stdlib.h>
#include "card_unix.h"
*/
import "C"

import (
	"unsafe"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

// card is a smart card through PC/SC: the system's on macOS, pcsc-lite (BSD) on Linux.
// It is held exclusively, and reset when closed, so the PIN doesn't stay accepted.
type card struct{ context, handle C.long }

func openCard() (*card, error) {
	// pcsc-lite is loaded at run time, so WorkFort neither needs it to build nor to
	// start: without it, only the operations that need it are refused.
	if C.hk_pcsc_load() == 0 {
		return nil, hardwarekey.Unsupported("pcsc-lite isn't installed")
	}
	c := &card{}
	if code := C.hk_pcsc_establish(&c.context); code != 0 {
		return nil, openError(uint32(code))
	}
	err := c.connect()
	if err != nil {
		C.hk_pcsc_release(c.context)
		return nil, err
	}
	return c, nil
}

func (c *card) connect() error {
	var n C.ulong
	if code := C.hk_pcsc_readers(c.context, nil, &n); code != 0 {
		return openError(uint32(code))
	}
	if n == 0 || n > 1<<16 {
		return hardwarekey.ErrNoDevice
	}
	list := make([]byte, n)
	if code := C.hk_pcsc_readers(c.context, (*C.char)(unsafe.Pointer(&list[0])), &n); code != 0 {
		return openError(uint32(code))
	}
	reader, err := yubiKey(readerNames(string(list[:min(int(n), len(list))])))
	if err != nil {
		return err
	}
	name := C.CString(reader)
	defer C.free(unsafe.Pointer(name))
	if code := C.hk_pcsc_connect(c.context, name, &c.handle); code != 0 {
		return openError(uint32(code))
	}
	return nil
}

func (c *card) Transmit(apdu []byte) ([]byte, error) {
	if len(apdu) == 0 {
		return nil, errLost
	}
	answer := make([]byte, maxCardAnswer)
	n := C.ulong(len(answer))
	code := C.hk_pcsc_transmit(c.handle, (*C.uchar)(&apdu[0]), C.ulong(len(apdu)), (*C.uchar)(&answer[0]), &n)
	if code != 0 || int(n) > len(answer) {
		clear(answer)
		return nil, errLost
	}
	return answer[:n], nil
}

func (c *card) Close() {
	C.hk_pcsc_disconnect(c.handle)
	C.hk_pcsc_release(c.context)
}
