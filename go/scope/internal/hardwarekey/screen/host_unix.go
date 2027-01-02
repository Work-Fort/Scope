// SPDX-License-Identifier: Apache-2.0

//go:build desktop && ((linux && !android) || darwin)

package screen

/*
#cgo linux pkg-config: gtk+-3.0
#cgo darwin CFLAGS: -fobjc-arc
#cgo darwin LDFLAGS: -framework Cocoa
#include <stdlib.h>
#include "host.h"
*/
import "C"

import (
	"sync"
	"unsafe"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey/device"
)

// Native is GTK's or AppKit's windows. The main thread has to run its loop, as
// webview.Run does.
type Native struct{}

var (
	mu      sync.Mutex
	last    uintptr
	answers = map[uintptr]chan Answer{} // by window
)

// window makes room for the answers of a new window.
func window() (id uintptr, answered chan Answer, done func()) {
	mu.Lock()
	defer mu.Unlock()
	last++
	id, answered = last, make(chan Answer, 1)
	answers[id] = answered
	return id, answered, func() {
		mu.Lock()
		defer mu.Unlock()
		delete(answers, id)
	}
}

//export hkAnswered
func hkAnswered(id C.uintptr_t, what, key C.int, pin *C.char, size C.int) {
	a := Answer{Closed, nil, int(key)}
	switch what {
	case C.HK_AGREED:
		a.Kind, a.PIN = Agreed, hardwarekey.NewPIN(C.GoBytes(unsafe.Pointer(pin), size))
	case C.HK_OTHER_KEY:
		a.Kind = OtherKey
	}
	mu.Lock()
	defer mu.Unlock()
	select {
	case answers[uintptr(id)] <- a:
	default: // nobody waits for a second one
		a.PIN.Wipe()
	}
}

// text calls f with a C copy of each text.
func text(f func(c []*C.char), texts ...string) {
	c := make([]*C.char, len(texts))
	for i, t := range texts {
		c[i] = C.CString(t)
	}
	f(c)
	for _, p := range c {
		C.free(unsafe.Pointer(p))
	}
}

func flag(b bool) C.int {
	if b {
		return 1
	}
	return 0
}

func (Native) Ask(r hardwarekey.Review, asksPIN, front bool) Answer {
	id, answered, done := window()
	defer done()
	var review *C.hk_review
	text(func(c []*C.char) { review = C.hk_review_new(c[0], c[1], flag(r.Short), c[2], c[3], c[4], c[5]) }, r.Title, r.Button(), r.Intro, keyLabel, string(r.PIN), otherPIN(r.PIN))
	for _, l := range r.Lines {
		text(func(c []*C.char) { C.hk_review_line(review, c[0], c[1], flag(l.Code), flag(l.Apart)) }, l.Name, l.Value)
	}
	for _, k := range r.Keys {
		text(func(c []*C.char) { C.hk_review_key(review, c[0]) }, k)
	}
	C.hk_ask(C.uintptr_t(id), review, C.int(r.Key), flag(asksPIN), flag(front))
	return <-answered
}

func message(id uintptr, title string, body Step, button string, failed, front bool) {
	text(func(c []*C.char) {
		C.hk_message(C.uintptr_t(id), c[0], c[1], c[2], c[3], flag(body.Working), flag(failed), flag(front))
	}, title, body.Text, body.Note, button)
}

func (Native) Wait(step Step, cancel *hardwarekey.Cancel, work func(uintptr)) {
	id, answered, done := window()
	defer done()
	message(id, waitTitle, step, "Cancel", false, true)
	finished := make(chan struct{})
	go func() {
		defer close(finished)
		work(0)
	}()
	select {
	case <-answered:
		cancel.Cancel()
		<-finished
	case <-finished:
	}
	C.hk_close(C.uintptr_t(id))
}

func (Native) Report(body string, failed, front bool) {
	id, answered, done := window()
	defer done()
	message(id, reportTitle, Step{Text: body}, "Close", failed, front)
	<-answered
	C.hk_close(C.uintptr_t(id))
}

func (Native) SystemAsksFIDOPIN() bool { return false }

func (Native) WithKey(fido bool, window uintptr, work func(hardwarekey.Key) error) error {
	return device.With(fido, window, work)
}
