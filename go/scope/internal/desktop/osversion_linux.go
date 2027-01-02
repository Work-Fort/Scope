// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"cmp"
	"os"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop/internal/kit"
)

// OSVersion is the system's version for people, or "". On Linux it has the name of the
// distribution: "43" alone would say nothing, and some have no version at all.
func OSVersion() string { return linuxVersion(kit.OSReleaseFile) }

func linuxVersion(file string) string {
	data, err := os.ReadFile(file)
	if err != nil {
		return ""
	}
	distro := kit.ParseOSRelease(string(data))
	return cmp.Or(distro["PRETTY_NAME"], distro["NAME"])
}
