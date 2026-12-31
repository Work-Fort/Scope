// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop/internal/kit"
)

const prefsFile = "desktop-prefs.json"

// Prefs are the desktop's own preferences, in the config directory. The Rust app
// reads and writes the same file.
type Prefs struct {
	// CloseToTray: closing the window hides it instead of quitting.
	CloseToTray bool `json:"close_to_tray"`
}

// ReadPrefs: a missing or unreadable file gives the defaults.
func ReadPrefs(dir string) Prefs {
	var defaults Prefs
	data, err := os.ReadFile(filepath.Join(dir, prefsFile))
	if err != nil {
		return defaults
	}
	p := defaults
	if err := json.Unmarshal(data, &p); err != nil {
		slog.Warn("ignoring invalid "+prefsFile, "error", err)
		return defaults
	}
	return p
}

func writePrefs(dir string, p Prefs) error {
	data, err := kit.Pretty(p)
	if err != nil {
		return err
	}
	return kit.WriteFile(filepath.Join(dir, prefsFile), data)
}
