// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (darwin || windows)

package desktop

import "runtime"

func canShowIcon() error { return nil }

func regularIcon() []byte {
	if runtime.GOOS == "windows" {
		if ico, err := icoOf(regularPNG); err == nil {
			return ico
		}
	}
	return regularPNG
}
