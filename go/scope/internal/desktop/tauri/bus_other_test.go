// SPDX-License-Identifier: Apache-2.0

//go:build !linux

package tauri

import "testing"

func noBus(*testing.T) bool { return false }
