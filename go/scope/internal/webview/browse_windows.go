// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package webview

import "golang.org/x/sys/windows"

func browse(address string) error {
	return windows.ShellExecute(0, windows.StringToUTF16Ptr("open"), windows.StringToUTF16Ptr(address), nil, nil, windows.SW_SHOWNORMAL)
}
