// SPDX-License-Identifier: Apache-2.0

package serialbridge

import (
	"regexp"
	"strconv"
	"strings"
)

var (
	windowsUSB  = regexp.MustCompile(`(?i)^USB\\VID_([0-9A-F]{4})&PID_([0-9A-F]{4})[^\\]*\\(.+)$`)
	windowsPart = regexp.MustCompile(`(?i)^USB\\VID_[0-9A-F]{4}&PID_[0-9A-F]{4}[^\\]*&MI_([0-9A-F]{2})[^\\]*\\`)
	// FTDI's driver puts its own bus between: FTDIBUS\VID_0403+PID_6001+<serial><A to D>\0000.
	windowsFTDI = regexp.MustCompile(`(?i)^FTDIBUS\\VID_([0-9A-F]{4})\+PID_([0-9A-F]{4})\+([^\\]+)([A-D])\\`)
)

// windowsPort reads a port's device instance ID and, for a part of a composite
// device, that of its parent. Only these tell Windows' USB serial numbers.
func windowsPort(id, parent string) attached {
	a := attached{iface: -1}
	describe := func(m []string) {
		vendor, _ := strconv.ParseUint(m[1], 16, 16)
		product, _ := strconv.ParseUint(m[2], 16, 16)
		a.usb, a.vendor, a.product = true, uint16(vendor), uint16(product)
		// Windows makes up an ID with & for a device without a serial number.
		if !strings.Contains(m[3], "&") {
			a.serial = m[3]
		}
	}
	if m := windowsFTDI.FindStringSubmatch(id); m != nil {
		describe(m)
		channel := int(strings.ToUpper(m[4])[0] - 'A')
		if channel > 0 || a.product == 0x6010 || a.product == 0x6011 { // FT2232, FT4232
			a.iface = channel
		}
		return a
	}
	if m := windowsPart.FindStringSubmatch(id); m != nil {
		n, _ := strconv.ParseUint(m[1], 16, 8)
		a.iface = int(n)
		// Its own last part is made up, even if it has no &.
		device := windowsUSB.FindStringSubmatch(parent)
		if device == nil || windowsPart.MatchString(parent) {
			describe(windowsUSB.FindStringSubmatch(id))
			a.serial = ""
			return a
		}
		describe(device)
		return a
	}
	if m := windowsUSB.FindStringSubmatch(id); m != nil {
		describe(m)
	}
	return a
}
