// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package webview

/*
#cgo pkg-config: gtk+-3.0 webkit2gtk-4.1 atk
#include <stdlib.h>
#include "atk_key_listener_guard.h"
#include "host_linux.h"
*/
import "C"

import (
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"unsafe"

	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
)

type system struct {
	c    C.wf_window
	page pageState // main thread only
}

// Run shows windows until Quit. Call it on the main thread, which the caller has
// locked in an init function. start runs there first.
func Run(start func()) error {
	// These turn the sandbox off, or let others inspect the page.
	for _, name := range []string{"WEBKIT_FORCE_SANDBOX", "WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS", "WEBKIT_INSPECTOR_SERVER", "WEBKIT_INSPECTOR_HTTP_SERVER"} {
		os.Unsetenv(name)
	}
	// Without them WebKit ends the whole process at the first page.
	for _, name := range []string{"bwrap", "xdg-dbus-proxy"} {
		if _, err := exec.LookPath(name); err != nil {
			return errors.New("the WebView's sandbox needs the program " + name)
		}
	}
	// The web processes get this environment.
	for name, value := range videoEnv(os.LookupEnv) {
		os.Setenv(name, value)
	}
	var guard C.int
	if C.wf_init(&guard) == 0 {
		return errors.New("no display")
	}
	if guard != C.WORKFORT_ATK_GUARD_INSTALLED {
		slog.Warn("no guard against the crash of GTK's accessibility (docs/desktop/linux-accessibility-crash.md)", "code", int(guard))
	}
	Do(start)
	C.gtk_main()
	return nil
}

// Quit ends all main loops: GTK may run one in another.
func Quit() { C.wf_quit() }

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
	var extensions *C.char
	if dir, err := webExtensions(); err != nil {
		slog.Warn("no WebKit extensions: videos show up in the desktop's media controls", "error", err)
	} else if dir != "" {
		extensions = text(dir)
	}
	var preview, previewKey, previewScript *C.char
	if o := w.Page.PreviewOrigin; w.Page.PreviewKey != "" {
		preview, previewKey, previewScript = text(strings.TrimPrefix(o, "http://")), text(w.Page.PreviewKey), text(loopback.PreviewScript(o))
	}
	w.native.c = C.wf_open(C.uintptr_t(w.id), text(w.Title), w.look(), text(w.Page.Origin+"/"),
		text(loopback.BootHeader), text(w.Page.Boot), text(w.startScript()), proxy, extensions, preview, previewKey, previewScript)
	return nil
}

func (w *Window) run(script string) {
	c := C.CString(script)
	defer C.free(unsafe.Pointer(c))
	C.wf_eval(w.native.c.view, c)
}

func (w *Window) close() { C.wf_close(w.native.c.window) }

func (w *Window) show() { C.wf_show(w.native.c.window) }

func (w *Window) hide() { C.gtk_widget_hide(w.native.c.window) }

func (w *Window) setTitle(title string) {
	c := C.CString(title)
	defer C.free(unsafe.Pointer(c))
	C.gtk_window_set_title((*C.GtkWindow)(unsafe.Pointer(w.native.c.window)), c)
}

func (w *Window) resize(width, height int) {
	C.gtk_window_resize((*C.GtkWindow)(unsafe.Pointer(w.native.c.window)), C.gint(width), C.gint(height))
}

func (w *Window) reload() { C.wf_reload(w.native.c.view) }

// load is the reload after a crash, when there is no process to end.
func (w *Window) load() { C.wf_load(w.native.c.view) }

// settle ends what the page that is gone had asked the user.
func (w *Window) settle() {
	C.wf_settle(w.native.c.view)
	C.wf_unpick()
}

func (w *Window) ping(answered func()) { C.wf_ping(w.native.c.view, C.uintptr_t(keep(answered))) }

func (w *Window) status() Status { return statusOf(C.wf_status(w.native.c.window)) }

func (w *Window) attention(on bool) {
	var hint C.gboolean
	if on {
		hint = 1
	}
	C.gtk_window_set_urgency_hint((*C.GtkWindow)(unsafe.Pointer(w.native.c.window)), hint)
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

//export wfEnded
func wfEnded(id C.uintptr_t, reason C.int) {
	if w := find(uintptr(id)); w != nil {
		w.processEnded(ending(reason), fmt.Sprintf("%d.%d.%d", C.webkit_get_major_version(), C.webkit_get_minor_version(), C.webkit_get_micro_version()))
	}
}

//export wfMovedTo
func wfMovedTo(id C.uintptr_t, address *C.char) {
	if w := find(uintptr(id)); w != nil {
		w.movedTo(C.GoString(address))
	}
}

//export wfLoad
func wfLoad(id C.uintptr_t, event, status C.int) {
	if w := find(uintptr(id)); w != nil {
		w.loading(loadEvent(event), int(status))
	}
}

//export wfLoadFailed
func wfLoadFailed(id C.uintptr_t, domain *C.char, code C.int) {
	if w := find(uintptr(id)); w != nil {
		w.loadFailed(C.GoString(domain), int(code))
	}
}

//export wfResponsive
func wfResponsive(yes C.int) {
	if yes != 0 {
		report("WorkFort web process is responsive again")
	} else {
		report("WorkFort web process is unresponsive")
	}
}

// cameraAnswer is the user's, for this run of the app: never stored. Main thread only.
var cameraAnswer = cameraUnasked

const (
	cameraUnasked  = int(C.WF_CAMERA_ASK)
	cameraAllowed  = int(C.WF_CAMERA_ALLOW)
	cameraDeclined = int(C.WF_CAMERA_DENY)
)

// wfCamera decides about the camera for the page at address.
//
//export wfCamera
func wfCamera(id C.uintptr_t, address *C.char) C.int {
	if w := find(uintptr(id)); w == nil || !w.camera(C.GoString(address)) {
		return C.WF_CAMERA_DENY
	}
	return C.int(cameraAnswer)
}

//export wfCameraAnswered
func wfCameraAnswered(allow C.int) {
	cameraAnswer = cameraDeclined
	if allow != 0 {
		cameraAnswer = cameraAllowed
	}
}

//export wfRun
func wfRun(id C.uintptr_t) { runPosted(uintptr(id)) }

//export wfClosed
func wfClosed(id C.uintptr_t) { gone(uintptr(id)) }

//export wfNavigate
func wfNavigate(id C.uintptr_t, address *C.char) C.int {
	if navigate(uintptr(id), C.GoString(address)) {
		return 1
	}
	return 0
}
