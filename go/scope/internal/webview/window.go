// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package webview

import (
	"errors"
	"sync"
	"time"
)

// Window is one window on the screen. Its methods may be called from any goroutine.
type Window struct {
	Options
	id     uintptr
	native system
}

// Reopened (a click on the Dock icon) and QuitAsked (the menu, or the end of the
// session) are macOS's questions, on the main thread. Set them before Run.
var Reopened, QuitAsked func()

var (
	mu     sync.Mutex
	last   uintptr
	shown  = map[uintptr]*Window{}
	posted = map[uintptr]func(){}
)

// Do runs f on the main thread, later.
func Do(f func()) { post(keep(f)) }

// keep has runPosted call f, once.
func keep(f func()) (id uintptr) {
	mu.Lock()
	defer mu.Unlock()
	last++
	posted[last] = f
	return last
}

func runPosted(id uintptr) {
	mu.Lock()
	f := posted[id]
	delete(posted, id)
	mu.Unlock()
	if f != nil {
		f()
	}
}

// Open shows a window. Call it on the main thread: from Run's start or from Do.
func Open(o Options) (*Window, error) {
	mu.Lock()
	last++
	w := &Window{Options: o, id: last}
	shown[w.id] = w
	mu.Unlock()
	if err := w.open(); err != nil {
		forget(w.id)
		return nil, err
	}
	return w, nil
}

func find(id uintptr) *Window {
	mu.Lock()
	defer mu.Unlock()
	return shown[id]
}

func forget(id uintptr) *Window {
	mu.Lock()
	defer mu.Unlock()
	w := shown[id]
	delete(shown, id)
	return w
}

// Send dispatches an event of docs/frontend/host-bridge.md in the page.
func (w *Window) Send(event string, detail any) { w.eval(w.eventScript(event, detail)) }

func (w *Window) eval(script string) {
	Do(func() {
		if find(w.id) != nil {
			w.run(script)
		}
	})
}

func (w *Window) Close() {
	Do(func() {
		if find(w.id) != nil {
			w.close()
		}
	})
}

// Show brings the window to the front, also a hidden or minimised one.
func (w *Window) Show() { w.do(w.show) }

func (w *Window) Hide() { w.do(w.hide) }

// SetTitle changes what the title bar and the list of windows say.
func (w *Window) SetTitle(title string) { w.do(func() { w.setTitle(title) }) }

// Resize gives the page this much room, in its own (CSS) pixels. A window that fills the
// screen stays as it is.
func (w *Window) Resize(width, height int) { w.do(func() { w.resize(width, height) }) }

// Reload loads the page again, without its help: it may hang.
func (w *Window) Reload() { w.do(w.reload) }

// Attention asks for the user on the taskbar or the dock, or stops that.
func (w *Window) Attention(on bool) { w.do(func() { w.attention(on) }) }

// Status asks the main thread and waits, so don't call it there. A window that is
// gone, or a main thread that doesn't answer, gives the zero Status.
func (w *Window) Status() Status {
	c := make(chan Status, 1)
	w.do(func() { c <- w.status() })
	select {
	case s := <-c:
		return s
	case <-time.After(2 * time.Second):
		return Status{}
	}
}

// Ping asks the page for a sign of life. sent is called on the main thread when the
// question goes to the page, and answered when that ran it or has no process. Elsewhere
// than on Linux the main thread answers for the page.
func (w *Window) Ping(sent, answered func()) {
	w.do(func() { sent(); w.ping(answered) })
}

func focused(id uintptr) {
	if w := find(id); w != nil && w.Options.Focused != nil {
		w.Options.Focused()
	}
}

func (w *Window) do(f func()) {
	Do(func() {
		if find(w.id) != nil {
			f()
		}
	})
}

// PickFolder asks the user for a folder, and calls done on the main thread: with ""
// if they chose none. The page can't choose for them.
func PickFolder(title string, done func(path string, err error)) {
	Do(func() {
		pick(title, true, func(paths []string, err error) {
			if len(paths) == 0 {
				done("", err)
				return
			}
			done(paths[0], err)
		})
	})
}

// PickFiles is PickFolder for any number of files.
func PickFiles(title string, done func(paths []string, err error)) {
	Do(func() { pick(title, false, done) })
}

func pick(title string, folder bool, done func([]string, error)) {
	if startPick(done) {
		showPicker(title, folder)
	}
}

var picked func([]string, error) // main thread only: one dialog at a time

func startPick(done func([]string, error)) bool {
	if picked != nil {
		done(nil, errors.New("something is being chosen already"))
		return false
	}
	picked = done
	return true
}

func endPick(paths []string, err error) {
	if done := picked; done != nil {
		picked = nil
		done(paths, err)
	}
}

// closing answers the close button.
func closing(id uintptr) (hide bool) {
	w := find(id)
	return w != nil && w.CloseRequested != nil && w.CloseRequested()
}

func moved(id uintptr, g Geometry) {
	if w := find(id); w != nil && w.Moved != nil && g.Width > 0 && g.Height > 0 {
		w.Moved(g)
	}
}

// gone: the system ended the window.
func gone(id uintptr) {
	if w := forget(id); w != nil && w.Closed != nil {
		w.Closed()
	}
}

func navigate(id uintptr, address string) bool {
	w := find(id)
	return w != nil && w.navigate(address)
}
