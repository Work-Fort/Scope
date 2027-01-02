// SPDX-License-Identifier: Apache-2.0

package shellbridge

import "strings"

// quote makes s one word of a POSIX shell.
func quote(s string) string {
	plain := func(r rune) bool {
		return r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("/._-+,:@%", r)
	}
	if s != "" && strings.IndexFunc(s, func(r rune) bool { return !plain(r) }) < 0 {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// windowsInstallCommand is for PowerShell. The one who runs it may be another admin than the
// owner. PowerShell waits for a program with windows, and shows what it says, only in a pipe.
func windowsInstallCommand(program, owner string) string {
	return "& '" + strings.ReplaceAll(program, "'", "''") + "' shell-helper install --owner " + owner + " | Out-Host"
}
