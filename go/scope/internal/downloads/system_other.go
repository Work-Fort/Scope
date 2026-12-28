// SPDX-License-Identifier: Apache-2.0

//go:build !linux

package downloads

// systemTaskbar: the taskbar button and the Dock icon belong to the window, so the
// app shows the progress itself (Options.Taskbar).
func systemTaskbar() (show func(Taskbar), stop func()) {
	return func(Taskbar) {}, func() {}
}
