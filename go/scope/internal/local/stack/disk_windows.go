// SPDX-License-Identifier: Apache-2.0

package stack

import "golang.org/x/sys/windows"

// DiskFree is the space that this user can still fill on the disk of dir, which
// must exist.
func DiskFree(dir string) (uint64, error) {
	p, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return 0, err
	}
	var free uint64
	err = windows.GetDiskFreeSpaceEx(p, &free, nil, nil)
	return free, err
}
