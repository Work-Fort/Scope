// SPDX-License-Identifier: Apache-2.0

package serialbridge

import (
	"regexp"
	"strings"
	"testing"
)

// hiveSerial is what Hive takes as a device's serial.
var hiveSerial = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`)

func usbPort(name, serial string, iface int) attached {
	return attached{name: name, path: "/dev/" + name, usb: true, vendor: 0x10c4, product: 0xea60, serial: serial, iface: iface}
}

func TestHardwareID(t *testing.T) {
	for _, c := range []struct {
		serial string
		iface  int
		want   string // "" for none, "hash" for a hashed serial
	}{
		{"A50285BI", -1, "10c4:ea60:A50285BI"},
		{"A50285BI", 1, "10c4:ea60:A50285BI:if1"},
		{"7C:DF:A1:00:11:22", 0, "10c4:ea60:7C:DF:A1:00:11:22:if0"},
		{"", -1, ""},
		{"  ", -1, ""},
		// What factories give every unit.
		{"0001", -1, ""},
		{"0", -1, ""},
		{"00000000", -1, ""},
		{"ffffffff", -1, ""},
		{"0123456789ABCDEF", -1, ""},
		{"123456", -1, ""},
		{"1234567890", -1, ""},
		// What Hive doesn't take, or what reads like something else.
		{"AB/12 34", -1, "hash"},
		{"Ünit", 2, "hash"},
		{"A5:if1", -1, "hash"},
		{strings.Repeat("xy", 63), 7, "hash"},
	} {
		got := usbPort("ttyUSB0", c.serial, c.iface).hardwareID()
		if c.want == "hash" {
			if !strings.HasPrefix(got, "10c4:ea60:sha256-") {
				t.Errorf("%q: %q, want a hash", c.serial, got)
			}
		} else if got != c.want {
			t.Errorf("%q: %q, want %q", c.serial, got, c.want)
		}
		if got != "" && !hiveSerial.MatchString(got) {
			t.Errorf("%q: Hive refuses %q", c.serial, got)
		}
	}
	if a, b := usbPort("a", "AB 1", -1).hardwareID(), usbPort("b", "AB/1", -1).hardwareID(); a == b {
		t.Errorf("different serials share %q", a)
	}
}

func TestIdentify(t *testing.T) {
	s := &System{}
	clone := func(plug string) attached {
		a := usbPort("ttyUSB1", "", -1)
		a.socket, a.attachment = "0000:00:14.0:usb2.00:2", plug
		return a
	}
	identify := func(found ...attached) []PortInfo {
		t.Helper()
		ports := s.identify(found)
		for _, p := range ports {
			if !hiveSerial.MatchString(p.ID) || p.PhysicalPortID != "" && !hiveSerial.MatchString(p.PhysicalPortID) {
				t.Errorf("Hive refuses %+v", p)
			}
		}
		return ports
	}
	ports := identify(usbPort("ttyUSB0", "A5", -1), clone("1-4"), attached{name: "COM1", path: "COM1", iface: -1})
	if !ports[0].Persistable || ports[0].ID != "10c4:ea60:A5" {
		t.Errorf("with a serial: %+v", ports[0])
	}
	for _, p := range ports[1:] {
		if p.Persistable || !strings.HasPrefix(p.ID, "session:") || strings.Contains(p.ID, "ea60") || strings.Contains(p.ID, "COM") {
			t.Errorf("without a serial: %+v", p)
		}
	}
	if ports[1].PhysicalPortID != "port:0000:00:14.0:usb2.00:2" || ports[2].PhysicalPortID != "" {
		t.Errorf("sockets: %q, %q", ports[1].PhysicalPortID, ports[2].PhysicalPortID)
	}
	if again := identify(clone("1-4")); again[0].ID != ports[1].ID {
		t.Error("the session ID changed while the port stayed")
	}
	swapped := identify(clone("1-5"))
	if swapped[0].ID == ports[1].ID {
		t.Error("another board in the socket got the session ID")
	}
	if swapped[0].PhysicalPortID != ports[1].PhysicalPortID {
		t.Error("another board in the socket changed the socket's ID")
	}
	if again := identify(clone("1-4")); again[0].ID == ports[1].ID {
		t.Error("a session ID came back after its port was gone")
	}

	twins := identify(usbPort("ttyUSB0", "A5", -1), usbPort("ttyUSB1", "A5", -1))
	if twins[0].Persistable || twins[1].Persistable || twins[0].ID == twins[1].ID {
		t.Errorf("two devices with one identity: %+v", twins)
	}
	if two := identify(usbPort("ttyUSB0", "A5", 0), usbPort("ttyUSB1", "A5", 1)); !two[0].Persistable || !two[1].Persistable || two[0].ID == two[1].ID {
		t.Errorf("two ports of one device: %+v", two)
	}
}

func TestWindowsPort(t *testing.T) {
	const composite = `USB\VID_10C4&PID_EA70\00F3B2`
	for _, c := range []struct {
		id, parent, want string
		usb              bool
	}{
		{`USB\VID_10C4&PID_EA60\A1B2C3`, "", "10c4:ea60:A1B2C3", true},
		{`USB\VID_1A86&PID_7523\5&2C0A1F&0&2`, "", "", true},
		{`USB\VID_10C4&PID_EA70&MI_01\6&1A2B&0&0001`, composite, "10c4:ea70:00F3B2:if1", true},
		{`USB\VID_10C4&PID_EA70&MI_01\6&1A2B&0&0001`, `USB\VID_10C4&PID_EA70\6&77&0&3`, "", true},
		{`USB\VID_10C4&PID_EA70&MI_01\MADEUP`, "", "", true},
		{`FTDIBUS\VID_0403+PID_6001+A50285BIA\0000`, "", "0403:6001:A50285BI", true},
		{`FTDIBUS\VID_0403+PID_6010+FT12AB\0000`, "", "0403:6010:FT12A:if1", true},
		{`FTDIBUS\VID_0403+PID_6001+6&1F&0&2A\0000`, "", "", true},
		{`ACPI\PNP0501\1`, "", "", false},
	} {
		a := windowsPort(c.id, c.parent)
		if got := a.hardwareID(); got != c.want || a.usb != c.usb {
			t.Errorf("%s: %q (USB: %v), want %q", c.id, got, a.usb, c.want)
		}
	}
}

func TestMacPorts(t *testing.T) {
	device := func(serial, children string) string {
		return `<dict><key>idVendor</key><integer>12346</integer><key>idProduct</key><integer>4097</integer>
			<key>locationID</key><integer>336592896</integer><key>IORegistryEntryID</key><integer>4295</integer>
			<key>built-in</key><false/><key>data</key><data>AAEC</data><key>offset</key><integer>-1</integer>` + serial +
			`<key>IORegistryEntryChildren</key><array>` + children + `</array></dict>`
	}
	port := func(number, path string) string {
		return `<dict><key>idVendor</key><integer>12346</integer><key>bInterfaceNumber</key><integer>` + number + `</integer>
			<key>IORegistryEntryChildren</key><array><dict><key>IOCalloutDevice</key><string>` + path + `</string></dict></array></dict>`
	}
	const serial = `<key>USB Serial Number</key><string>7C:DF:A1</string><key>USB Product Name</key><string>JTAG</string>`
	const head = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0">`
	// A hub, with one device that has two interfaces and one that has one.
	tree := head + `<array>` + device("", device(serial, port("0", "/dev/cu.usbmodem1")+port("2", "/dev/cu.usbmodem3"))+
		device("", port("0", "/dev/cu.usbserial-10"))) + `</array></plist>`
	ports, err := macPorts(strings.NewReader(tree))
	if err != nil || len(ports) != 3 {
		t.Fatalf("%v, %v", ports, err)
	}
	for path, want := range map[string]string{"/dev/cu.usbmodem1": "303a:1001:7C:DF:A1:if0", "/dev/cu.usbmodem3": "303a:1001:7C:DF:A1:if2", "/dev/cu.usbserial-10": ""} {
		if got := ports[path].hardwareID(); got != want {
			t.Errorf("%s: %q, want %q", path, got, want)
		}
	}
	if p := ports["/dev/cu.usbmodem3"]; p.label != "JTAG" || p.physicalPortID() != "port:14100000:if2" || p.attachment != "4295" {
		t.Errorf("%+v", p)
	}
	if ports, err := macPorts(strings.NewReader("")); err != nil || len(ports) != 0 {
		t.Errorf("without USB devices: %v, %v", ports, err)
	}
	if _, err := macPorts(strings.NewReader(tree[:len(tree)/2])); err == nil {
		t.Error("half a list is no error")
	}
}
