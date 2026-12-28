// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop/internal/kit"
)

const windowFile = "window-state.json"

// Sizes of the main window, as in tauri.conf.json.
const (
	DefaultWidth, DefaultHeight = 1024, 768
	MinWidth, MinHeight         = 375, 600

	// maxExtent is more than any desktop has, in pixels.
	maxExtent = 32767
	// grip is how much of the window must be on a screen to move it from there.
	grip = 64
)

// Rect is a part of the desktop, in the window system's units.
type Rect struct{ X, Y, Width, Height int }

// WindowState is where the main window was. The Rust app doesn't keep it.
type WindowState struct {
	Width  int `json:"width"`
	Height int `json:"height"`
	// X and Y are nil when the window system decides (Wayland, the first start).
	X *int `json:"x"`
	Y *int `json:"y"`
	// Maximized: the rest is then the size to go back to.
	Maximized bool `json:"maximized"`
}

// Clamp gives a state that shows a usable window on one of the screens; without
// screens, on a desktop of unknown size.
func (s WindowState) Clamp(screens []Rect) WindowState {
	if s.Width <= 0 || s.Height <= 0 {
		s.Width, s.Height = DefaultWidth, DefaultHeight
	}
	s.Width = min(max(s.Width, MinWidth), maxExtent)
	s.Height = min(max(s.Height, MinHeight), maxExtent)
	if s.X == nil || s.Y == nil || !reachable(*s.X, *s.Y, s.Width, screens) {
		s.X, s.Y = nil, nil
	}
	return s
}

// reachable: the user can take hold of the window's top edge.
func reachable(x, y, width int, screens []Rect) bool {
	if x < -maxExtent || x > maxExtent || y < -maxExtent || y > maxExtent {
		return false
	}
	for _, r := range screens {
		if x+width >= r.X+grip && x+grip <= r.X+r.Width && y >= r.Y && y+grip <= r.Y+r.Height {
			return true
		}
	}
	return len(screens) == 0
}

// LoadWindowState gives the window's place, or the default one.
func LoadWindowState(dir string, screens []Rect) WindowState {
	var s WindowState
	if data, err := os.ReadFile(filepath.Join(dir, windowFile)); err == nil {
		if err := json.Unmarshal(data, &s); err != nil {
			slog.Warn("ignoring invalid "+windowFile, "error", err)
			s = WindowState{}
		}
	}
	return s.Clamp(screens)
}

// SaveWindowState: call it when the window hides or closes, not on every move.
func SaveWindowState(dir string, s WindowState) error {
	data, err := kit.Pretty(s.Clamp(nil))
	if err != nil {
		return err
	}
	return kit.WriteFile(filepath.Join(dir, windowFile), data)
}
