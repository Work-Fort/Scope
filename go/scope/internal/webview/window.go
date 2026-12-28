// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package webview

import (
	"errors"
	"sync"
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
func Do(f func()) {
	mu.Lock()
	last++
	id := last
	posted[id] = f
	mu.Unlock()
	post(id)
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
	Do(func() { pickFolder(title, done) })
}

var picked func(string, error) // main thread only: one dialog at a time

func startPick(done func(string, error)) bool {
	if picked != nil {
		done("", errors.New("a folder is being chosen already"))
		return false
	}
	picked = done
	return true
}

func endPick(path string, err error) {
	if done := picked; done != nil {
		picked = nil
		done(path, err)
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
