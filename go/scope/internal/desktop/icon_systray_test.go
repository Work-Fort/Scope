// SPDX-License-Identifier: Apache-2.0

//go:build desktop && linux && !race

// Not under the race detector: the library counts the versions of its menu
// without a lock (refresh, 150 ms after GetLayout), which only dates the menu.

package desktop

import (
	"fmt"
	"testing"

	"github.com/godbus/dbus/v5"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop/internal/fakebus"
)

// The real icon on a bus that only records.
func TestTheIconOnTheBus(t *testing.T) {
	bus := fakebus.Start(t, func(string, []any) []any { return nil })
	i := newIcon()
	chosen := make(chan string, 1)
	if err := i.start(func(id string) { chosen <- id }, nil); err != nil {
		t.Fatal(err)
	}
	s := menuState{bridge: &BridgeStatus{Enabled: true, Phones: []Phone{{LocalID: "a", Label: "sdk_phone: ready", Shared: true}}}}
	const menuPath = "/StatusNotifierItem/menu"
	labels := func() (all []string, ids map[string]int32) {
		ids = map[string]int32{}
		// The library's first answer after a new menu leaves the submenus out.
		bus.Call(menuPath, "com.canonical.dbusmenu", "GetLayout", int32(0), int32(-1), []string{})
		body := bus.Call(menuPath, "com.canonical.dbusmenu", "GetLayout", int32(0), int32(-1), []string{})
		var walk func(node []any)
		walk = func(node []any) {
			props := node[1].(map[string]dbus.Variant)
			if l, ok := props["label"].Value().(string); ok && l != "" {
				all = append(all, l)
				ids[l] = node[0].(int32)
			}
			for _, child := range node[2].([]dbus.Variant) {
				walk(child.Value().([]any))
			}
		}
		if len(body) != 2 {
			t.Fatal(body...)
		}
		walk(body[1].([]any))
		return all, ids
	}
	i.render(s.menu())
	got, before := labels()
	if want := "[Show WorkFort Not signed in to a fort sdk__phone: ready Edit access… Turn Off Phone & Serial Sharing Open Settings… Reload window Quit WorkFort]"; fmt.Sprint(got) != want {
		t.Errorf("got  %v\nwant %v", got, want)
	}
	s.visible = true
	i.render(s.menu())
	if _, ids := labels(); ids["Hide WorkFort"] != before["Show WorkFort"] {
		t.Error("a change of text made a new item")
	}
	s.update = "v2.0.0"
	i.render(s.menu())
	got, ids := labels()
	if len(got) != 9 || got[5] != "Update available (v2.0.0)…" {
		t.Errorf("%q", got)
	}
	bus.Call(menuPath, "com.canonical.dbusmenu", "Event", ids["Edit access…"], "clicked", dbus.MakeVariant(""), uint32(0))
	if id := <-chosen; id != "tray-phone:access:a" {
		t.Error(id)
	}
	i.stop()
}
