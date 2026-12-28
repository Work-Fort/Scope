// SPDX-License-Identifier: Apache-2.0

package toast

import (
	"testing"

	"github.com/godbus/dbus/v5"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop/internal/fakebus"
)

func TestOnlyTheUserEndsAToast(t *testing.T) {
	read := func(member string, body ...any) string {
		id, how, ok := endOf(&dbus.Signal{Path: object, Name: service + "." + member, Body: body})
		if !ok || id != 7 {
			return "nothing"
		}
		return [...]string{"clicked", "dismissed", "dropped"}[how]
	}
	for _, c := range []struct{ got, want string }{
		{read("ActionInvoked", uint32(7), "default"), "clicked"},
		{read("ActionInvoked", uint32(7), "other"), "nothing"},
		{read("NotificationClosed", uint32(7), uint32(1)), "dropped"},
		{read("NotificationClosed", uint32(7), uint32(2)), "dismissed"},
		{read("NotificationClosed", uint32(7), uint32(3)), "dropped"},
		{read("ActivationToken", uint32(7), "token"), "nothing"},
		{read("NotificationClosed", "7", uint32(2)), "nothing"},
		{read("NotificationClosed"), "nothing"},
	} {
		if c.got != c.want {
			t.Errorf("got %s, want %s", c.got, c.want)
		}
	}
}

func TestToastsOnTheBus(t *testing.T) {
	type call struct {
		member string
		body   []any
	}
	calls := make(chan call, 16)
	next := uint32(0)
	bus := fakebus.Start(t, func(member string, body []any) []any {
		calls <- call{member, body}
		if member == "Notify" {
			next++
			return []any{next}
		}
		return nil
	})
	toasts, page := testToasts(newSystem())
	defer toasts.Close()

	invoke(t, toasts, "show_desktop_notification", `{"title":"Ada","body":"<b>hi</b>","route":" /chat?x=1 ","silent":true}`)
	n := <-calls
	hints := n.body[6].(map[string]dbus.Variant)
	if n.body[0] != "WorkFort" || n.body[3] != "Ada" || n.body[4] != "<b>hi</b>" || n.body[7] != int32(-1) ||
		hints["suppress-sound"].Value() != true || len(hints) != 1 {
		t.Fatalf("plain toast: %v", n)
	}
	bus.Signal(object, service, "ActionInvoked", uint32(1), "default")
	page.expect(t, "window", openRouteEvent+" /chat?x=1")

	// A pinned one, which the user closes.
	invoke(t, toasts, "show_desktop_notification", `{"title":"Down","criticalId":5}`)
	n = <-calls
	hints = n.body[6].(map[string]dbus.Variant)
	if n.body[7] != int32(0) || hints["urgency"].Value() != byte(2) || hints["sound-name"].Value() != "dialog-warning" {
		t.Fatalf("critical toast: %v", n)
	}
	page.expect(t, "attention true")
	bus.Signal(object, service, "NotificationClosed", uint32(9), uint32(2)) // of another program
	bus.Signal(object, service, "NotificationClosed", uint32(2), uint32(2))
	page.expect(t, criticalHandledEvent+" 5")

	// The bus goes away with a toast on screen: the next one connects again.
	invoke(t, toasts, "show_desktop_notification", `{"title":"Down","criticalId":6}`)
	<-calls
	page.expect(t, "attention true")
	bus.Drop()
	s := toasts.sys.(*server)
	for gone := false; !gone; {
		s.mu.Lock()
		gone = s.conn == nil
		s.mu.Unlock()
	}
	invoke(t, toasts, "show_desktop_notification", `{"title":"Again"}`)
	if n := <-calls; n.body[3] != "Again" {
		t.Fatalf("after the bus went: %v", n)
	}
	page.quiet(t)
}

func TestNoBusIsAnError(t *testing.T) {
	t.Setenv("DBUS_SESSION_BUS_ADDRESS", "unix:path="+t.TempDir()+"/none")
	toasts, _ := testToasts(newSystem())
	if _, err := toasts.Invoke(t.Context(), "show_desktop_notification", []byte(`{"title":"x"}`)); err == nil {
		t.Fatal("a toast that nobody sees must be an error")
	}
}
