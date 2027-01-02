// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (darwin || windows)

package webview

func (w *Window) ping(answered func()) { answered() }
