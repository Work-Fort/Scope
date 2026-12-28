// SPDX-License-Identifier: Apache-2.0

//go:build linux || darwin

package stack

import "golang.org/x/sys/unix"

// DiskFree is the space that this user can still fill on the disk of dir, which
// must exist.
func DiskFree(dir string) (uint64, error) {
	var s unix.Statfs_t
	if err := unix.Statfs(dir, &s); err != nil {
		return 0, err
	}
	return uint64(s.Bavail) * uint64(s.Bsize), nil
}
