// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package desktop

import (
	"runtime"
	"slices"
	"strings"

	"fyne.io/systray"
)

// trayIcon is the icon of fyne.io/systray, of which a program has one.
type trayIcon struct {
	ready    chan struct{}
	end      func()
	selected func(string)

	dressed bool
	shown   []Item
	items   []*systray.MenuItem // of shown, depth first, without separators
}

func newIcon() icon { return &trayIcon{ready: make(chan struct{})} }

func (t *trayIcon) start(selected func(string), tapped func()) error {
	if err := canShowIcon(); err != nil {
		return err
	}
	t.selected = selected
	// Elsewhere a click opens the menu, whose first item does the same. Linux hosts
	// choose by whether there is a handler, and the library's one for macOS would
	// also get the right clicks that open the menu.
	if runtime.GOOS == "windows" {
		systray.SetOnTapped(tapped)
	}
	// With an external loop the library leaves NSApp's delegate alone.
	begin, end := systray.RunWithExternalLoop(func() { close(t.ready) }, nil)
	begin()
	t.end = end
	return nil
}

func (t *trayIcon) render(menu []Item) {
	<-t.ready
	if !t.dressed {
		t.dressed = true
		systray.SetTemplateIcon(templatePNG, regularIcon())
		systray.SetTooltip("WorkFort")
	}
	if t.shown != nil && sameShape(t.shown, menu) {
		old, now := flat(t.shown), flat(menu)
		for i, item := range t.items {
			if old[i].Title != now[i].Title {
				item.SetTitle(escape(now[i].Title))
			}
		}
	} else {
		systray.ResetMenu()
		t.items = nil
		for _, i := range menu {
			if i.separator() {
				systray.AddSeparator()
				continue
			}
			item := systray.AddMenuItem(escape(i.Title), "")
			t.add(item, i)
			for _, child := range i.Items {
				t.add(item.AddSubMenuItem(escape(child.Title), ""), child)
			}
		}
	}
	t.shown = menu
}

func (t *trayIcon) add(item *systray.MenuItem, i Item) {
	t.items = append(t.items, item)
	if i.Disabled {
		item.Disable()
	}
	go func() { // until the item is removed
		for range item.ClickedCh {
			go t.selected(i.ID)
		}
	}()
}

func (t *trayIcon) stop() {
	// macOS takes the icon away with the program; the library would stop NSApp.
	if runtime.GOOS == "darwin" {
		return
	}
	// The library fails without the bus, which may have gone.
	defer func() { _ = recover() }()
	t.end()
}

func flat(menu []Item) []Item {
	var all []Item
	for _, i := range menu {
		if !i.separator() {
			all = append(append(all, i), i.Items...)
		}
	}
	return slices.Clip(all)
}

// escape keeps a phone's name from marking a shortcut key.
func escape(title string) string {
	switch runtime.GOOS {
	case "linux":
		return strings.ReplaceAll(title, "_", "__")
	case "windows":
		return strings.ReplaceAll(title, "&", "&&")
	}
	return title
}
