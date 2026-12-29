// SPDX-License-Identifier: Apache-2.0

//go:build desktop && darwin && !macos_device_bridge

package main

// hasDeviceBridge is off on macOS until it was tried on a Mac: Settings and the tray don't
// show it, and nothing looks at USB. The tag macos_device_bridge switches it on.
const hasDeviceBridge = false
