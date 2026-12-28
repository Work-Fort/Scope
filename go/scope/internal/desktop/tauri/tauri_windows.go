// SPDX-License-Identifier: Apache-2.0

package tauri

import (
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32                   = windows.NewLazySystemDLL("user32.dll")
	findWindow               = user32.NewProc("FindWindowW")
	sendMessageTimeout       = user32.NewProc("SendMessageTimeoutW")
	postMessage              = user32.NewProc("PostMessageW")
	allowSetForegroundWindow = user32.NewProc("AllowSetForegroundWindow")
	registerClass            = user32.NewProc("RegisterClassExW")
	unregisterClass          = user32.NewProc("UnregisterClassW")
	createWindow             = user32.NewProc("CreateWindowExW")
	destroyWindow            = user32.NewProc("DestroyWindow")
	defWindowProc            = user32.NewProc("DefWindowProcW")
	postQuitMessage          = user32.NewProc("PostQuitMessage")
	getMessage               = user32.NewProc("GetMessageW")
	dispatchMessage          = user32.NewProc("DispatchMessageW")
)

const (
	wmDestroy        = 0x0002
	wmClose          = 0x0010
	wmCopyData       = 0x004A
	wsExToolWindow   = 0x00000080
	wsExNoActivate   = 0x08000000
	smtoAbortIfHung  = 0x0002
	startOfTheTauris = 1542 // WMCOPYDATA_SINGLE_INSTANCE_DATA
	maxStart         = 64 << 10
)

type copyData struct {
	kind uintptr
	size uint32
	data unsafe.Pointer
}

type windowClass struct {
	size, style                        uint32
	proc                               uintptr
	classExtra, windowExtra            int32
	instance, icon, cursor, background uintptr
	menu, name                         *uint16
	smallIcon                          uintptr
}

type message struct {
	window  uintptr
	message uint32
	w, l    uintptr
	time    uint32
	x, y    int32
	private uint32
}

// claim takes a mutex and makes the hidden window that starts send their arguments to:
// the folder and the arguments with "|" between them, and a zero byte.
func claim(id string, second func([]string)) (func(), error) {
	class, name := windows.StringToUTF16Ptr(id+"-sic"), windows.StringToUTF16Ptr(id+"-siw")
	mutex, err := windows.CreateMutex(nil, false, windows.StringToUTF16Ptr(id+"-sim"))
	if errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		windows.CloseHandle(mutex)
		return nil, hand(class, name)
	}
	if err != nil {
		return nil, err
	}
	type made struct {
		window uintptr
		err    error
	}
	ready, ended := make(chan made), make(chan struct{})
	go func() {
		defer close(ended)
		runtime.LockOSThread() // a window belongs to its thread
		defer runtime.UnlockOSThread()
		var instance windows.Handle
		windows.GetModuleHandleEx(0, nil, &instance)
		c := windowClass{name: class, instance: uintptr(instance), proc: windows.NewCallback(func(window uintptr, msg uint32, w uintptr, l *copyData) uintptr {
			switch msg {
			case wmCopyData:
				if l.kind == startOfTheTauris && l.size > 0 && l.size <= maxStart {
					text, _, _ := strings.Cut(string(unsafe.Slice((*byte)(l.data), l.size)), "\x00")
					if parts := strings.Split(text, "|"); len(parts) > 1 {
						go second(parts[1:])
					}
				}
				return 1
			case wmClose:
				destroyWindow.Call(window)
				return 0
			case wmDestroy:
				postQuitMessage.Call(0)
				return 0
			}
			r, _, _ := defWindowProc.Call(window, uintptr(msg), w, uintptr(unsafe.Pointer(l)))
			return r
		})}
		c.size = uint32(unsafe.Sizeof(c))
		if r, _, err := registerClass.Call(uintptr(unsafe.Pointer(&c))); r == 0 {
			ready <- made{err: fmt.Errorf("window class: %w", err)}
			return
		}
		defer unregisterClass.Call(uintptr(unsafe.Pointer(class)), uintptr(instance))
		window, _, err := createWindow.Call(wsExToolWindow|wsExNoActivate, uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(name)),
			0, 0, 0, 0, 0, 0, 0, uintptr(instance), 0)
		if window == 0 {
			ready <- made{err: fmt.Errorf("window: %w", err)}
			return
		}
		ready <- made{window: window}
		var m message
		for {
			if r, _, _ := getMessage.Call(uintptr(unsafe.Pointer(&m)), 0, 0, 0); int32(r) <= 0 {
				return
			}
			dispatchMessage.Call(uintptr(unsafe.Pointer(&m)))
		}
	}()
	m := <-ready
	if m.err != nil {
		windows.CloseHandle(mutex)
		return nil, m.err
	}
	return func() {
		postMessage.Call(m.window, wmClose, 0, 0)
		<-ended
		windows.CloseHandle(mutex)
	}, nil
}

func hand(class, name *uint16) error {
	window, _, _ := findWindow.Call(uintptr(unsafe.Pointer(class)), uintptr(unsafe.Pointer(name)))
	if window == 0 {
		return errors.New("the Tauri app is starting or ending")
	}
	// It may come to the front: this start has the user's click.
	var pid uint32
	windows.GetWindowThreadProcessId(windows.HWND(window), &pid)
	if pid != 0 {
		allowSetForegroundWindow.Call(uintptr(pid))
	}
	text := append([]byte(workingDir()+"|"+strings.Join(os.Args, "|")), 0)
	data := copyData{kind: startOfTheTauris, size: uint32(len(text)), data: unsafe.Pointer(&text[0])}
	var result uintptr
	if r, _, err := sendMessageTimeout.Call(window, wmCopyData, 0, uintptr(unsafe.Pointer(&data)), smtoAbortIfHung, 5000, uintptr(unsafe.Pointer(&result))); r == 0 {
		return fmt.Errorf("the Tauri app doesn't answer: %w", err)
	}
	return ErrRunning
}
