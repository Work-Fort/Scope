// SPDX-License-Identifier: Apache-2.0

package devicebridge

import "testing"

func TestWindowsNames(t *testing.T) {
	id, ok := windowsInstance(`\\?\usb#vid_18d1&pid_4ee7&mi_01#6&1a2b&0&0001#{f72fe0d4-cbcb-407d-8814-9ed673d0dd6b}`)
	if !ok || id != `USB\VID_18D1&PID_4EE7&MI_01\6&1A2B&0&0001` || !partOfDevice(id) {
		t.Errorf("%s %v", id, ok)
	}
	for _, bad := range []string{"", `\\?\hid#a#b#{c}`, `usb#a#b#{c}`, `\\?\usb#a`} {
		if id, ok := windowsInstance(bad); ok {
			t.Errorf("%s: %s", bad, id)
		}
	}
	if got := windowsDevice(`USB\VID_18D1&PID_4EE7\0A1B2C`); got != (usbDevice{vendor: 0x18d1, product: 0x4ee7, serial: "0A1B2C"}) {
		t.Errorf("%+v", got)
	}
	if got := windowsDevice(`USB\VID_18D1&PID_4EE7\5&1a2b&0&3`); got.serial != "" {
		t.Errorf("a made-up serial: %+v", got)
	}
}
