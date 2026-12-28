// SPDX-License-Identifier: Apache-2.0

package downloads

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	shell32        = windows.NewLazySystemDLL("shell32.dll")
	parseName      = shell32.NewProc("ILCreateFromPathW")
	freeID         = shell32.NewProc("ILFree")
	openAndSelect  = shell32.NewProc("SHOpenFolderAndSelectItems")
	errNotInFolder = errors.New("the shell doesn't find the file")
)

func downloadDir() (string, error) {
	return windows.KnownFolderPath(windows.FOLDERID_Downloads, 0)
}

// reveal selects the file in Explorer.
func reveal(_ context.Context, path string) error {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return err
	}
	// COM belongs to the thread.
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	// An error means that the thread has COM in another mode, which works too.
	if err := windows.CoInitializeEx(0, windows.COINIT_APARTMENTTHREADED); err == nil || err == windows.Errno(windows.S_FALSE) {
		defer windows.CoUninitialize()
	}
	id, _, _ := parseName.Call(uintptr(unsafe.Pointer(name)))
	if id == 0 {
		return errNotInFolder
	}
	defer freeID.Call(id)
	// Without items, the ID itself is selected in its folder.
	if hr, _, _ := openAndSelect.Call(id, 0, 0, 0); int32(hr) < 0 {
		return fmt.Errorf("the shell answered 0x%08x", uint32(hr))
	}
	return nil
}
