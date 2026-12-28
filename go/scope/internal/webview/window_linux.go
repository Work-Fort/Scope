// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package webview

/*
#cgo pkg-config: gtk+-3.0 webkit2gtk-4.1
#include <stdlib.h>
#include "host_linux.h"
*/
import "C"

import (
	"errors"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"unsafe"

	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
)

type system struct{ c C.wf_window }

// Run shows windows until Quit. Call it on the main thread, which the caller has
// locked in an init function. start runs there first.
func Run(start func()) error {
	// Any of these turns WebKit's sandbox off, for this process and its children.
	for _, name := range []string{"WEBKIT_FORCE_SANDBOX", "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS", "WEBKIT_INSPECTOR_SERVER", "WEBKIT_INSPECTOR_HTTP_SERVER"} {
		os.Unsetenv(name)
	}
	// Without it WebKit ends the whole process when it starts the first page.
	for _, name := range []string{"bwrap", "xdg-dbus-proxy"} {
		if _, err := exec.LookPath(name); err != nil {
			return errors.New("the WebView's sandbox needs the program " + name)
		}
	}
	if C.wf_init() == 0 {
		return errors.New("no display")
	}
	Do(start)
	C.gtk_main()
	return nil
}

func Quit() { Do(func() { C.gtk_main_quit() }) }

func post(id uintptr) { C.wf_post(C.uintptr_t(id)) }

// httpsProxy is for the files that load straight from storage.
func httpsProxy() string {
	r := &http.Request{URL: &url.URL{Scheme: "https", Host: "storage.invalid"}}
	if p, err := http.ProxyFromEnvironment(r); err == nil && p != nil {
		return p.String()
	}
	return ""
}

func (w *Window) open() error {
	var free []unsafe.Pointer
	text := func(s string) *C.char {
		c := C.CString(s)
		free = append(free, unsafe.Pointer(c))
		return c
	}
	defer func() {
		for _, p := range free {
			C.free(p)
		}
	}()
	var proxy *C.char
	if p := httpsProxy(); p != "" {
		proxy = text(p)
	}
	width, height := w.size()
	w.native.c = C.wf_open(C.uintptr_t(w.id), text(w.Title), C.int(width), C.int(height), text(w.Page.Origin+"/"),
		text(loopback.BootHeader), text(w.Page.Boot), text(w.startScript()), proxy)
	return nil
}

func (w *Window) run(script string) {
	c := C.CString(script)
	defer C.free(unsafe.Pointer(c))
	C.wf_eval(w.native.c.view, c)
}

func (w *Window) close() { C.wf_close(w.native.c.window) }

//export wfRun
func wfRun(id C.uintptr_t) { runPosted(uintptr(id)) }

//export wfClosed
func wfClosed(id C.uintptr_t) { gone(uintptr(id)) }

//export wfNavigate
func wfNavigate(id C.uintptr_t, address *C.char, clicked C.int) C.int {
	if navigate(uintptr(id), C.GoString(address), clicked != 0) {
		return 1
	}
	return 0
}
