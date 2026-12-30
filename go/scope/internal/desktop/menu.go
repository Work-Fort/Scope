// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"fmt"
	"slices"
	"strings"
)

// Item is an entry of the tray menu. One without an ID and a title is a separator.
type Item struct {
	ID       string
	Title    string
	Disabled bool
	Items    []Item // of a submenu
}

func (i Item) separator() bool { return i.ID == "" && i.Title == "" }

const (
	menuToggle       = "tray-toggle"
	menuStatus       = "tray-status"
	menuSettings     = "tray-settings"
	menuReload       = "tray-reload"
	menuDeviceStatus = "tray-device-status"
	menuDeviceToggle = "tray-device-toggle"
	menuUpdate       = "tray-update"
	menuRestart      = "tray-restart"
	menuSudo         = "tray-sudo"
	menuQuit         = "tray-quit"
	// menuPhone starts the items of a phone's submenu: tray-phone:<action>:<local id>.
	menuPhone = "tray-phone:"
)

const (
	phoneTakeBack      = "take-back"
	phoneExtendDefault = "extend-default"
	phoneExtend        = "extend"
	phoneLend          = "lend"
)

// Phone is an attached phone as the tray shows it.
type Phone struct {
	LocalID string
	Name    string // e.g. "Pixel 5"
	Label   string // with its loan, e.g. "Pixel 5: lent to scope-lead until 14:30"
	Note    string // why it doesn't work; "" when it does
	Shared  bool   // the fort has it
	Lent    bool
	Endless bool // the loan has no end to extend
}

// BridgeStatus is the device bridge as the tray shows it.
type BridgeStatus struct {
	Enabled bool
	Phones  []Phone
}

// menuState is all that the menu depends on.
type menuState struct {
	visible     bool
	forts       []string
	bridge      *BridgeStatus // nil: there is none
	loanMinutes uint32
	update      string // the version that is out; ""
	restart     bool   // an updated program waits on disk
	sudo        bool
	sudoOpen    int
}

func (s menuState) menu() []Item {
	items := []Item{
		{ID: menuToggle, Title: toggleLabel(s.visible)},
		{},
		{ID: menuStatus, Title: statusSummary(s.forts), Disabled: true},
	}
	if b := s.bridge; b != nil {
		phones := phoneMenus(*b, s.loanMinutes)
		if len(phones) == 0 {
			title := "Device bridge: off"
			if b.Enabled {
				title = "Device bridge: no phone attached"
			}
			phones = []Item{{ID: menuDeviceStatus, Title: title, Disabled: true}}
		}
		items = append(items, phones...)
		title := "Turn On Device Bridge"
		if b.Enabled {
			title = "Turn Off Device Bridge"
		}
		items = append(items, Item{ID: menuDeviceToggle, Title: title})
	}
	items = append(items, Item{})
	if s.update != "" {
		items = append(items, Item{ID: menuUpdate, Title: "Update available (" + s.update + ")…"})
	}
	if s.restart {
		items = append(items, Item{ID: menuRestart, Title: "Restart WorkFort (updated)"})
	}
	if s.sudo {
		items = append(items, Item{ID: menuSudo, Title: sudoLabel(s.sudoOpen)})
	}
	return append(items,
		Item{ID: menuSettings, Title: "Open Settings…"},
		Item{ID: menuReload, Title: "Reload window"},
		Item{ID: menuQuit, Title: "Quit WorkFort"})
}

func phoneMenus(b BridgeStatus, loanMinutes uint32) []Item {
	if !b.Enabled {
		return nil
	}
	var menus []Item
	for _, p := range b.Phones {
		menu := Item{ID: menuPhone + ":" + p.LocalID, Title: p.Label}
		add := func(action, title string) {
			menu.Items = append(menu.Items, Item{ID: menuPhone + action + ":" + p.LocalID, Title: title})
		}
		if p.Note != "" {
			menu.Items = append(menu.Items, Item{ID: "tray-note", Title: p.Note, Disabled: true})
		}
		switch {
		case p.Lent:
			add(phoneTakeBack, "Take Back")
			if p.Endless {
				break
			}
			add(phoneExtendDefault, extendLabel(loanMinutes))
			add(phoneExtend, "Extend…")
		case p.Shared:
			add(phoneLend, "Lend to…")
		case p.Note == "":
			menu.Items = append(menu.Items, Item{ID: "tray-note", Title: "Not connected to the fort", Disabled: true})
		}
		menus = append(menus, menu)
	}
	return menus
}

// parsePhoneItem splits the ID of an item in a phone's submenu. A local ID may
// contain ":".
func parsePhoneItem(id string) (action, localID string, ok bool) {
	rest, ok := strings.CutPrefix(id, menuPhone)
	if !ok {
		return "", "", false
	}
	action, localID, ok = strings.Cut(rest, ":")
	if !ok || !slices.Contains([]string{phoneTakeBack, phoneExtendDefault, phoneExtend, phoneLend}, action) {
		return "", "", false
	}
	return action, localID, true
}

func toggleLabel(visible bool) string {
	if visible {
		return "Hide WorkFort"
	}
	return "Show WorkFort"
}

func sudoLabel(open int) string {
	if open == 0 {
		return "Sudo Requests…" // only a note about an agent that wasn't told
	}
	return fmt.Sprintf("Sudo Requests (%d)…", open)
}

// statusSummary says which forts WorkFort is signed in to.
func statusSummary(forts []string) string {
	forts = slices.Compact(slices.Sorted(slices.Values(forts)))
	switch len(forts) {
	case 0:
		return "Not signed in to a fort"
	case 1:
		return "Fort: " + forts[0] + " · signed in"
	}
	return fmt.Sprintf("Forts: %d signed in", len(forts))
}

// sameShape: b can be shown by changing the texts of a.
func sameShape(a, b []Item) bool {
	return slices.EqualFunc(a, b, func(x, y Item) bool {
		return x.ID == y.ID && x.separator() == y.separator() && sameShape(x.Items, y.Items)
	})
}
