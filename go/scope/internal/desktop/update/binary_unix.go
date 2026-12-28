// SPDX-License-Identifier: Apache-2.0

//go:build unix

package update

import (
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

type fileID struct{ dev, ino uint64 }

func idOf(info os.FileInfo) (fileID, bool) {
	s, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return fileID{}, false
	}
	return fileID{uint64(s.Dev), uint64(s.Ino)}, true
}

func canRun(path string) bool { return unix.Access(path, unix.R_OK|unix.X_OK) == nil }
