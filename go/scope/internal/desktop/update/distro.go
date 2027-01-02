// SPDX-License-Identifier: Apache-2.0

package update

import (
	"os"
	"slices"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop/internal/kit"
)

const osReleaseFile = kit.OSReleaseFile

// Command is what the user runs in a terminal to update WorkFort.
type Command struct {
	Command string `json:"command"`
	Caption string `json:"caption"` // names the distribution
}

// linuxCommand is nil unless WorkFort has a package for this distribution and the
// user a program that installs it. Only Arch Linux and what is made from it have one,
// in the AUR. It never upgrades the whole system (-Syu).
func linuxCommand(osRelease string, lookPath func(string) (string, error)) *Command {
	data, err := os.ReadFile(osRelease)
	if err != nil {
		return nil
	}
	distro := kit.ParseOSRelease(string(data))
	if distro["ID"] != "arch" && !slices.Contains(strings.Fields(distro["ID_LIKE"]), "arch") {
		return nil
	}
	for _, helper := range []string{"paru", "yay"} {
		if _, err := lookPath(helper); err != nil {
			continue
		}
		c := &Command{Command: helper + " -S workfort", Caption: "Run in a terminal:"}
		name := distro["NAME"]
		if name == "" {
			name = distro["PRETTY_NAME"]
		}
		if name != "" {
			c.Caption = "Run in a terminal (" + name + "):"
		}
		return c
	}
	return nil
}
