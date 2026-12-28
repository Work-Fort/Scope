// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

func isInstalled(id, app string) bool {
	dirs := []string{"/Applications"}
	if id == "safari" {
		dirs = append(dirs, "/System/Cryptexes/App/System/Applications")
	} else if home := os.Getenv("HOME"); home != "" {
		dirs = append(dirs, filepath.Join(home, "Applications"))
	}
	for _, dir := range dirs {
		if info, err := os.Stat(filepath.Join(dir, app)); err == nil && info.IsDir() {
			return true
		}
	}
	return false
}

func defaultBrowser(ctx context.Context) string {
	home := os.Getenv("HOME")
	if home == "" {
		return ""
	}
	file := filepath.Join(home, "Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist")
	if _, err := os.Stat(file); errors.Is(err, fs.ErrNotExist) {
		return "safari" // nothing was ever chosen
	} else if err != nil {
		return ""
	}
	out, ok := outputWithin(ctx, lookupTimeout,
		exec.Command("/usr/bin/plutil", "-extract", "LSHandlers", "json", "-o", "-", file))
	if !ok {
		return ""
	}
	return defaultFromHandlers(out)
}

func scanBrowsers(ctx context.Context) (found []string, defaultID string) {
	for _, m := range macApps {
		if isInstalled(m.id, m.app) {
			found = append(found, m.id)
		}
	}
	return found, defaultBrowser(ctx)
}

func openBrowser(ctx context.Context, id, name, url string) error {
	for _, m := range macApps {
		if m.id != id || !isInstalled(m.id, m.app) {
			continue
		}
		// `open` returns once the browser has the address.
		if _, ok := outputWithin(ctx, 10*time.Second, exec.Command("/usr/bin/open", "-b", m.bundleID, url)); !ok {
			return notStarted(name)
		}
		return nil
	}
	return notInstalled(name)
}
