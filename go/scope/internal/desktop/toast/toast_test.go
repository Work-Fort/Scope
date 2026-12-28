// SPDX-License-Identifier: Apache-2.0

package toast

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

// page records what WorkFort does.
type page chan string

func testToasts(sys system) (*Toasts, page) {
	p := make(page, 16)
	return newToasts(Options{
		Emit:       func(event string, detail any) { p <- fmt.Sprint(event, " ", detail) },
		ShowWindow: func() { p <- "window" },
		Focused:    func() bool { return false },
		Attention:  func(on bool) { p <- fmt.Sprint("attention ", on) },
	}, sys), p
}

func (p page) expect(t *testing.T, want ...string) {
	t.Helper()
	for _, w := range want {
		select {
		case got := <-p:
			if got != w {
				t.Fatalf("got %q, want %q", got, w)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("no %q", w)
		}
	}
}

func (p page) quiet(t *testing.T) {
	t.Helper()
	select {
	case got := <-p:
		t.Fatalf("unexpected %q", got)
	default:
	}
}

func invoke(t *testing.T, toasts *Toasts, command, args string) {
	t.Helper()
	if _, err := toasts.Invoke(t.Context(), command, []byte(args)); err != nil {
		t.Fatal(err)
	}
}

// fake is a system whose toasts the test ends.
type fake struct {
	pinning bool
	shown   []message
	ended   []func(end)
	closed  []uint32
}

func (f *fake) show(_ context.Context, m message, ended func(end)) (uint32, error) {
	f.shown, f.ended = append(f.shown, m), append(f.ended, ended)
	return uint32(len(f.shown)), nil
}
func (f *fake) pins() bool { return f.pinning }
func (f *fake) close(_ context.Context, id uint32) error {
	f.closed = append(f.closed, id)
	return nil
}
func (f *fake) stop() {}

func TestOnlyAClickOpensARoute(t *testing.T) {
	f := &fake{}
	toasts, page := testToasts(f)
	for _, c := range []struct {
		route string
		how   end
		want  []string
	}{
		{"/chat", clicked, []string{"window", openRouteEvent + " /chat"}},
		{"/chat", dismissed, nil},
		{"/chat", dropped, nil},
		{"https://example.com", clicked, []string{"window"}},
		{"", clicked, []string{"window"}},
	} {
		invoke(t, toasts, "show_desktop_notification", fmt.Sprintf(`{"title":"x","body":null,"route":%q,"criticalId":null}`, c.route))
		f.ended[len(f.ended)-1](c.how)
		page.expect(t, c.want...)
		page.quiet(t)
	}
}

func TestCriticalToastsStayUntilSeenTo(t *testing.T) {
	f := &fake{pinning: true}
	toasts, page := testToasts(f)
	show := func(row int, silent bool) {
		invoke(t, toasts, "show_desktop_notification", fmt.Sprintf(`{"title":"x","route":"/r","criticalId":%d,"silent":%t}`, row, silent))
		page.expect(t, "attention true")
	}
	show(1, true)
	show(1, true) // a silent repeat leaves it
	if len(f.shown) != 1 || !f.shown[0].critical {
		t.Fatalf("shown: %v", f.shown)
	}
	show(1, false) // the system must play its sound
	if len(f.shown) != 2 || !slices.Equal(f.closed, []uint32{1}) {
		t.Fatalf("shown %v, closed %v", f.shown, f.closed)
	}
	f.ended[0](dismissed) // the replaced one: not the user's doing
	page.quiet(t)
	f.ended[1](clicked)
	page.expect(t, "window", openRouteEvent+" /r", criticalHandledEvent+" 1")

	show(2, true)
	f.ended[2](dropped) // by the server: still unread
	page.quiet(t)
	show(2, true)
	invoke(t, toasts, "close_critical_notifications", `{"ids":[2,99],"noneLeft":true}`)
	page.expect(t, "attention false")
	f.ended[3](dismissed)
	page.quiet(t)
	if !slices.Equal(f.closed, []uint32{1, 2, 4}) {
		t.Fatalf("closed %v", f.closed)
	}
}

func TestASystemWithoutPinnedToastsShowsPlainOnes(t *testing.T) {
	f := &fake{}
	toasts, page := testToasts(f)
	invoke(t, toasts, "show_desktop_notification", `{"title":"x","criticalId":1}`)
	page.expect(t, "attention true")
	invoke(t, toasts, "close_critical_notifications", `{"ids":[1],"noneLeft":false}`)
	if len(f.shown) != 1 || f.shown[0].critical || len(f.closed) != 0 {
		t.Fatalf("shown %v, closed %v", f.shown, f.closed)
	}
	page.quiet(t)
}

func TestArgumentsAreChecked(t *testing.T) {
	f := &fake{}
	toasts, _ := testToasts(f)
	for _, args := range []string{``, `{}`, `[]`, `{"title":1}`} {
		if _, err := toasts.Invoke(t.Context(), "show_desktop_notification", []byte(args)); err == nil {
			t.Errorf("%q was taken", args)
		}
	}
	if _, err := toasts.Invoke(t.Context(), "other", nil); err == nil {
		t.Error("unknown command was taken")
	}
	if got := clean("a\x00b\xff", 9); got != "ab\uFFFD" {
		t.Errorf("clean: %q", got)
	}
	if got := clean(strings.Repeat("ä", 20), 10); got != strings.Repeat("ä", 9)+"…" {
		t.Errorf("clean: %q", got)
	}
}
