// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package webview

import "unsafe"

// handle is what webviewtest asks: the window, which has the WebView.
func (w *Window) handle() unsafe.Pointer { return w.native.window }
