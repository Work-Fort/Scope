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
	// LoanMinutes is what the tray's quick extend adds to a phone's loan: a copy
	// of the shell's synced preference, which the page keeps up to date.
	LoanMinutes uint32 `json:"loan_minutes"`
}

const defaultLoanMinutes = 1440

// extendLabel is the tray item that adds minutes; "" when it isn't one of the
// choices of Settings > General (DURATIONS in web/shell/src/lib/lending.ts).
func extendLabel(minutes uint32) string {
	switch minutes {
	case 30:
		return "Extend by 30 Minutes"
	case 60:
		return "Extend by 1 Hour"
	case 240:
		return "Extend by 4 Hours"
	case 1440:
		return "Extend by 1 Day"
	case 10080:
		return "Extend by 7 Days"
	}
	return ""
}

// ReadPrefs: a missing or unreadable file gives the defaults.
func ReadPrefs(dir string) Prefs {
	defaults := Prefs{LoanMinutes: defaultLoanMinutes}
	data, err := os.ReadFile(filepath.Join(dir, prefsFile))
	if err != nil {
		return defaults
	}
	p := defaults
	if err := json.Unmarshal(data, &p); err != nil {
		slog.Warn("ignoring invalid "+prefsFile, "error", err)
		return defaults
	}
	if extendLabel(p.LoanMinutes) == "" {
		p.LoanMinutes = defaultLoanMinutes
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
