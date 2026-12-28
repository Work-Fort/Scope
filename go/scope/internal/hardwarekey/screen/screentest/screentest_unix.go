// SPDX-License-Identifier: Apache-2.0

//go:build desktop && ((linux && !android) || darwin)

package screentest

/*
#cgo linux pkg-config: gtk+-3.0
#cgo darwin CFLAGS: -fobjc-arc
#cgo darwin LDFLAGS: -framework Cocoa
#include <stdlib.h>
#include "screentest.h"
*/
import "C"

import "unsafe"

func do(w Window, what int, text string, number int) bool {
	title, t := C.CString(string(w)), C.CString(text)
	defer C.free(unsafe.Pointer(title))
	defer C.free(unsafe.Pointer(t))
	return C.hkt_do(title, C.int(what), t, C.int(number)) != 0
}

// Run runs the main loop until f is done. Call it on the main thread. False if there is
// no display.
func Run(f func()) bool {
	go func() {
		defer C.hkt_quit()
		f()
	}()
	return C.hkt_run() != 0
}
