// SPDX-License-Identifier: Apache-2.0

// Package toast shows the system's notifications. The page owns the policy (mute,
// quiet hours, focus, sounds, how often a critical one repeats) and asks for each.
//
// On Linux a click brings WorkFort to the front and opens the notification's
// route, and a critical toast stays until the user ends it or it is read elsewhere.
// macOS and Windows show plain toasts: a click opens no route, and a critical one
// goes away like any other and can't be closed from here. There the request for
// attention, the page's own alert and the repeats keep it noticeable.
package toast

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop/internal/kit"
)

const (
	// openRouteEvent has the route of a clicked toast.
	openRouteEvent = "workfort://open-route"
	// criticalHandledEvent has the row ID of a critical toast that the user clicked
	// or closed.
	criticalHandledEvent = "workfort://critical-handled"

	showTimeout = 15 * time.Second
	// Limits of a toast's texts, in characters: no system shows more.
	maxTitle = 512
	maxBody  = 4096
)

// Options of Toasts. All but Attention are required.
type Options struct {
	// Emit hands an event to the page.
	Emit func(event string, detail any)
	// ShowWindow brings the main window to the front.
	ShowWindow func()
	// Focused: the user is in the main window.
	Focused func() bool
	// Attention asks for the user on the taskbar or the dock, or stops that; nil
	// is fine.
	Attention func(on bool)
}

// message is a toast to show.
type message struct {
	title, body string
	silent      bool // WorkFort played the sound itself
	critical    bool
}

// end is how a toast went away.
type end int

const (
	clicked   end = iota
	dismissed     // by the user
	dropped       // by the system or by WorkFort: the user has not seen to it
)

// system shows toasts. ended is called once at most, on a goroutine of its own,
// and only for toasts that the system reports on.
type system interface {
	show(ctx context.Context, m message, ended func(end)) (id uint32, err error)
	// pins: critical toasts stay, and close takes them down.
	pins() bool
	close(ctx context.Context, id uint32) error
	stop()
}

type Toasts struct {
	o   Options
	sys system

	mu     sync.Mutex
	pinned map[int64]*pin // by the row ID of the notification
}

// pin is a critical toast on screen.
type pin struct{ id uint32 }

func New(o Options) *Toasts { return newToasts(o, newSystem()) }

func newToasts(o Options, sys system) *Toasts {
	return &Toasts{o: o, sys: sys, pinned: map[int64]*pin{}}
}

// Close ends the connection to the system; toasts that are shown stay.
func (t *Toasts) Close() { t.sys.stop() }

// clicked brings WorkFort forward, on the route if there is one.
func (t *Toasts) clicked(route string) {
	t.o.ShowWindow()
	if route = strings.TrimSpace(route); strings.HasPrefix(route, "/") {
		t.o.Emit(openRouteEvent, route)
	}
}

func (t *Toasts) show(ctx context.Context, m message, route string) error {
	_, err := t.sys.show(ctx, m, func(e end) {
		if e == clicked {
			t.clicked(route)
		}
	})
	return err
}

// showCritical raises the toast of a notification, again if it is there.
func (t *Toasts) showCritical(ctx context.Context, row int64, m message, route string) error {
	if t.o.Attention != nil && !t.o.Focused() {
		t.o.Attention(true)
	}
	if !t.sys.pins() {
		return t.show(ctx, m, route)
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if old := t.pinned[row]; old != nil {
		if m.silent {
			return nil
		}
		// Anew, so that the system plays its sound.
		delete(t.pinned, row)
		t.sys.close(ctx, old.id)
	}
	m.critical = true
	p := &pin{}
	id, err := t.sys.show(ctx, m, func(e end) {
		t.mu.Lock()
		current := t.pinned[row] == p
		if current {
			delete(t.pinned, row)
		}
		t.mu.Unlock()
		// Taken down by close, or replaced: not the user's doing.
		if !current || e == dropped {
			return
		}
		if e == clicked {
			ctx, cancel := context.WithTimeout(context.Background(), showTimeout)
			defer cancel()
			t.sys.close(ctx, p.id) // some servers leave it there
			t.clicked(route)
		}
		t.o.Emit(criticalHandledEvent, row)
	})
	if err != nil {
		return err
	}
	p.id = id
	t.pinned[row] = p
	return nil
}

// closeCritical takes down the toasts of notifications that were seen to.
func (t *Toasts) closeCritical(ctx context.Context, rows []int64, noneLeft bool) {
	t.mu.Lock()
	for _, row := range rows {
		if p := t.pinned[row]; p != nil {
			delete(t.pinned, row)
			t.sys.close(ctx, p.id) // gone already is fine
		}
	}
	t.mu.Unlock()
	if noneLeft && t.o.Attention != nil {
		t.o.Attention(false)
	}
}

// Commands are what the page may call; Invoke answers them.
var Commands = []string{"show_desktop_notification", "close_critical_notifications"}

func (t *Toasts) Invoke(ctx context.Context, command string, args json.RawMessage) (any, error) {
	ctx, cancel := context.WithTimeout(ctx, showTimeout)
	defer cancel()
	switch command {
	case "show_desktop_notification":
		var in struct {
			Title      *string `json:"title"`
			Body       string  `json:"body"`
			Route      string  `json:"route"`
			Silent     bool    `json:"silent"`
			CriticalID *int64  `json:"criticalId"`
		}
		if err := kit.Decode(args, &in); err != nil {
			return nil, err
		}
		if in.Title == nil {
			return nil, errors.New("title is missing")
		}
		m := message{title: clean(*in.Title, maxTitle), body: clean(in.Body, maxBody), silent: in.Silent}
		if in.CriticalID != nil {
			return nil, t.showCritical(ctx, *in.CriticalID, m, in.Route)
		}
		return nil, t.show(ctx, m, in.Route)
	case "close_critical_notifications":
		var in struct {
			IDs      []int64 `json:"ids"`
			NoneLeft bool    `json:"noneLeft"`
		}
		if err := kit.Decode(args, &in); err != nil {
			return nil, err
		}
		t.closeCritical(ctx, in.IDs, in.NoneLeft)
		return nil, nil
	}
	return nil, errors.New("unknown command")
}

// clean bounds a text, and leaves out what no argument, variable or D-Bus string
// can hold.
func clean(s string, limit int) string {
	s = strings.ReplaceAll(strings.ToValidUTF8(s, "\uFFFD"), "\x00", "")
	if r := []rune(s); len(r) > limit {
		s = string(r[:limit-1]) + "…"
	}
	return s
}
