// SPDX-License-Identifier: Apache-2.0

package desktop

import "golang.org/x/sys/unix"

// OSVersion is the system's version for people, such as "15.2", or "".
func OSVersion() string {
	v, _ := unix.Sysctl("kern.osproductversion")
	return v
}
