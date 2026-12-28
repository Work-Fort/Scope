// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package webview

import "sync"

// Window is one window on the screen. Its methods may be called from any goroutine.
type Window struct {
	Options
	id     uintptr
	native system
}

var (
	mu      sync.Mutex
	last    uintptr
	windows = map[uintptr]*Window{}
	posted  = map[uintptr]func(){}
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
	windows[w.id] = w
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
	return windows[id]
}

func forget(id uintptr) *Window {
	mu.Lock()
	defer mu.Unlock()
	w := windows[id]
	delete(windows, id)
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

// gone: the system ended the window.
func gone(id uintptr) {
	if w := forget(id); w != nil && w.Closed != nil {
		w.Closed()
	}
}

func navigate(id uintptr, address string, clicked bool) bool {
	w := find(id)
	return w != nil && w.navigate(address, clicked)
}
