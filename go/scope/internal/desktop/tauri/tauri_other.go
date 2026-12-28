// SPDX-License-Identifier: Apache-2.0

//go:build !linux && !darwin && !windows

package tauri

func claim(string, func([]string)) (func(), error) { return func() {}, nil }
