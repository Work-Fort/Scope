// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"fmt"

	"golang.org/x/sys/windows"
)

// OSVersion is the system's version with its build, such as "10.0.26100": Windows 11 calls
// itself 10.0, too, and only the build tells them apart.
func OSVersion() string {
	v := windows.RtlGetVersion()
	return fmt.Sprintf("%d.%d.%d", v.MajorVersion, v.MinorVersion, v.BuildNumber)
}
