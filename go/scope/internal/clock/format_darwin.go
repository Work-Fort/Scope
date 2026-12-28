// SPDX-License-Identifier: Apache-2.0

package clock

import (
	"context"
	"os/exec"
	"strings"
	"time"
)

// HourCycle is "h23", "h12" or "" when the system doesn't say.
func HourCycle() string {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	// The switch in System Settings, if the user has set it.
	for key, cycle := range map[string]string{"AppleICUForce24HourTime": "h23", "AppleICUForce12HourTime": "h12"} {
		out, err := exec.CommandContext(ctx, "/usr/bin/defaults", "read", "-g", key).Output()
		if err == nil && strings.TrimSpace(string(out)) == "1" {
			return cycle
		}
	}
	// Else the locale's short time pattern.
	out, err := exec.CommandContext(ctx, "/usr/bin/osascript", "-l", "JavaScript", "-e",
		`ObjC.import("Foundation"); const f = $.NSDateFormatter.alloc.init; f.dateStyle = 0; f.timeStyle = 1; ObjC.unwrap(f.dateFormat)`).Output()
	if err != nil {
		return ""
	}
	return fromLDML(string(out))
}
