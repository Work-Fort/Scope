// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"strconv"
	"strings"
)

// What Windows' names of USB devices say. Kept out of usb_windows.go so that it is
// tested on every system.

// windowsInstance is the device instance ID in the path of an interface, such as
// \\?\usb#vid_18d1&pid_4ee7&mi_01#6&1a2b&0&0001#{guid}.
func windowsInstance(path string) (string, bool) {
	name, ok := strings.CutPrefix(path, `\\?\`)
	end := strings.LastIndex(name, "#")
	if !ok || end < 0 {
		return "", false
	}
	id := strings.ToUpper(strings.ReplaceAll(name[:end], "#", `\`))
	return id, strings.HasPrefix(id, `USB\`) && strings.Count(id, `\`) == 2
}

// windowsDevice reads the ID of a whole device. Windows makes up the last part,
// with an "&", for a phone that has no serial.
func windowsDevice(id string) (d usbDevice) {
	parts := strings.Split(id, `\`)
	if len(parts) != 3 {
		return d
	}
	for field := range strings.SplitSeq(strings.ToUpper(parts[1]), "&") {
		if v, ok := strings.CutPrefix(field, "VID_"); ok {
			n, _ := strconv.ParseUint(v, 16, 16)
			d.vendor = uint16(n)
		} else if v, ok := strings.CutPrefix(field, "PID_"); ok {
			n, _ := strconv.ParseUint(v, 16, 16)
			d.product = uint16(n)
		}
	}
	if !strings.Contains(parts[2], "&") {
		d.serial = parts[2]
	}
	return d
}

// partOfDevice: the interface is one of several, so its device is the parent.
func partOfDevice(id string) bool { return strings.Contains(id, "&MI_") }
