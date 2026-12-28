// SPDX-License-Identifier: Apache-2.0

package toast

import (
	"context"
	"os/exec"
	"strings"
)

// script never holds the texts: they are its arguments. It makes no sound, as the
// Rust app's toasts on macOS.
const script = `on run argv
	display notification (item 2 of argv) with title (item 1 of argv)
end run
`

// command: after "-", the script on standard input, nothing is read as an option.
func command(ctx context.Context, m message) *exec.Cmd {
	cmd := exec.CommandContext(ctx, "/usr/bin/osascript", "-", m.title, m.body)
	cmd.Stdin = strings.NewReader(script)
	return cmd
}
