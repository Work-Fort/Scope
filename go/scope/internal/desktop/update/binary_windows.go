// SPDX-License-Identifier: Apache-2.0

package update

import (
	"os"
	"syscall"
)

// fileID: the file index would need the file open, so times and size.
type fileID struct{ created, modified, size int64 }

func idOf(info os.FileInfo) (fileID, bool) {
	d, ok := info.Sys().(*syscall.Win32FileAttributeData)
	if !ok {
		return fileID{}, false
	}
	return fileID{d.CreationTime.Nanoseconds(), d.LastWriteTime.Nanoseconds(), info.Size()}, true
}

func canRun(string) bool { return true }
