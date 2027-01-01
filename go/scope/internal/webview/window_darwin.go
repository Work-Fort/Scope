// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package webview

/*
#cgo CFLAGS: -fobjc-arc
#cgo LDFLAGS: -framework Cocoa -framework WebKit
#include <stdlib.h>
#include "host_darwin.h"
*/
import "C"

import (
	"strings"
	"unsafe"

	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
)

type system struct{ window unsafe.Pointer }

// Run shows windows until Quit. Call it on the main thread, which the caller has
// locked in an init function. start runs there first.
func Run(start func()) error {
	Do(start)
	C.wf_run()
	return nil
}

func Quit() { Do(func() { C.wf_quit() }) }

func post(id uintptr) { C.wf_post(C.uintptr_t(id)) }

func (w *Window) open() error {
	args := [...]*C.char{C.CString(w.Title), C.CString(w.Page.Origin + "/"), C.CString(loopback.BootHeader), C.CString(w.Page.Boot), C.CString(w.startScript()),
		C.CString(strings.TrimPrefix(w.Page.PreviewOrigin, "http://")), C.CString(w.Page.PreviewKey), C.CString(loopback.PreviewScript(w.Page.PreviewOrigin))}
	defer func() {
		for _, c := range args {
			C.free(unsafe.Pointer(c))
		}
	}()
	w.native.window = C.wf_open(C.uintptr_t(w.id), args[0], w.look(), args[1], args[2], args[3], args[4], args[5], args[6], args[7])
	return nil
}

func (w *Window) run(script string) {
	c := C.CString(script)
	defer C.free(unsafe.Pointer(c))
	C.wf_eval(w.native.window, c)
}

func (w *Window) close() { C.wf_close(w.native.window) }

func (w *Window) show() { C.wf_show(w.native.window) }

func (w *Window) hide() { C.wf_hide(w.native.window) }

func (w *Window) setTitle(title string) {
	c := C.CString(title)
	defer C.free(unsafe.Pointer(c))
	C.wf_set_title(w.native.window, c)
}

func (w *Window) resize(width, height int) {
	C.wf_resize(w.native.window, C.int(width), C.int(height))
}

func (w *Window) reload() { C.wf_reload(w.native.window) }

func (w *Window) status() Status { return statusOf(C.wf_status(w.native.window)) }

func (w *Window) attention(on bool) {
	if on {
		C.wf_attention(1)
	} else {
		C.wf_attention(0)
	}
}

func statusOf(bits C.int) Status {
	return Status{Visible: bits&1 != 0, Minimized: bits&2 != 0, Focused: bits&4 != 0}
}

//export wfFocused
func wfFocused(id C.uintptr_t) { focused(uintptr(id)) }

// look is how the window comes up, for the C side.
func (w *Window) look() (l C.wf_look) {
	flag := func(b bool) C.int {
		if b {
			return 1
		}
		return 0
	}
	width, height := w.size()
	l.w, l.h, l.min_w, l.min_h = C.int(width), C.int(height), C.int(w.MinWidth), C.int(w.MinHeight)
	if p := w.Place; p != nil {
		l.placed, l.x, l.y, l.maximized = 1, C.int(p.X), C.int(p.Y), flag(p.Maximized)
	}
	l.hidden, l.background = flag(w.Hidden), flag(w.Background)
	return l
}

func showPicker(title string, folder bool) {
	pickedPaths = nil
	c := C.CString(title)
	defer C.free(unsafe.Pointer(c))
	var one C.int
	if folder {
		one = 1
	}
	C.wf_pick(c, one)
}

var pickedPaths []string // main thread only, while a dialog is closing

// wfPicked comes once for each path, and then with NULL.
//
//export wfPicked
func wfPicked(path *C.char) {
	if path != nil {
		pickedPaths = append(pickedPaths, C.GoString(path))
		return
	}
	paths := pickedPaths
	pickedPaths = nil
	endPick(paths, nil)
}

//export wfClosing
func wfClosing(id C.uintptr_t) C.int {
	if closing(uintptr(id)) {
		return 1
	}
	return 0
}

//export wfMoved
func wfMoved(id C.uintptr_t, x, y, w, h, maximized C.int) {
	moved(uintptr(id), Geometry{X: int(x), Y: int(y), Width: int(w), Height: int(h), Maximized: maximized != 0})
}

//export wfReopened
func wfReopened() {
	if Reopened != nil {
		Reopened()
	}
}

//export wfQuitAsked
func wfQuitAsked() {
	if QuitAsked != nil {
		QuitAsked()
		return
	}
	Quit()
}

//export wfRun
func wfRun(id C.uintptr_t) { runPosted(uintptr(id)) }

//export wfClosed
func wfClosed(id C.uintptr_t) { gone(uintptr(id)) }

// wfCamera: whether the page at address may ask the user for the camera.
//
//export wfCamera
func wfCamera(id C.uintptr_t, address *C.char) C.int {
	if w := find(uintptr(id)); w != nil && w.camera(C.GoString(address)) {
		return 1
	}
	return 0
}

//export wfNavigate
func wfNavigate(id C.uintptr_t, address *C.char) C.int {
	if navigate(uintptr(id), C.GoString(address)) {
		return 1
	}
	return 0
}
