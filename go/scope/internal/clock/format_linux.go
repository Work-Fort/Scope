// SPDX-License-Identifier: Apache-2.0

package clock

import (
	"context"
	"os"
	"os/exec"
	"strings"
	"time"
)

// HourCycle is "h23", "h12" or "" when the system doesn't say.
func HourCycle() string {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if isGNOME(os.Getenv("XDG_CURRENT_DESKTOP")) {
		out, err := exec.CommandContext(ctx, "gsettings", "get", "org.gnome.desktop.interface", "clock-format").Output()
		if err == nil {
			if cycle := fromGNOME(string(out)); cycle != "" {
				return cycle
			}
		}
	}
	out, _ := exec.CommandContext(ctx, "locale", "-k", "LC_TIME").Output()
	for line := range strings.Lines(string(out)) {
		if format, ok := strings.CutPrefix(strings.TrimSpace(line), "t_fmt="); ok {
			return fromStrftime(strings.Trim(format, `"`))
		}
	}
	return ""
}
