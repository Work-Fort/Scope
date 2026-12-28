// SPDX-License-Identifier: Apache-2.0
//go:build desktop && appstore

package webview

// Apple's App Store refuses programs with WebKit's private selectors. Without them a
// script that reads the clipboard after a click opens WebKit's menu with Paste.

// #cgo CFLAGS: -DWF_APP_STORE
import "C"
