// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (!darwin || macos_device_bridge)

package main

// hasDeviceBridge: phones on this computer's USB can be lent to the fort.
const hasDeviceBridge = true
