// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (darwin || windows)

package webview

import "testing"

// browser does the browser's part itself: a test machine's own one asks questions
// at its first start.
func browser(*testing.T) func(string) error {
	return func(address string) error { go follow(address); return nil }
}
