// SPDX-License-Identifier: Apache-2.0

package serialbridge

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"regexp"
	"strings"
)

// maxID is the longest device serial that Hive stores. It takes
// ^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$.
const maxID = 128

// attached is a port as the system describes it.
type attached struct {
	name, path, label string
	usb               bool
	vendor, product   uint16
	serial            string // iSerial, empty if the device has none
	// iface is the USB interface when the device has several, else -1. It must not
	// depend on which of its ports have shown up yet.
	iface int
	// socket is where the device is plugged in, empty if unknown.
	socket string
	// attachment changes when the device is plugged in again, as far as the
	// system tells.
	attachment string
}

var (
	plainID = regexp.MustCompile(`^[A-Za-z0-9._:-]+$`)
	// notPlain would read like another device's ID with an interface or a hash.
	notPlain = regexp.MustCompile(`:if[0-9]+$|^sha256-`)
)

// idPart is text as a part of an ID. What Hive doesn't take is hashed, since
// leaving characters out could make two devices the same.
func idPart(text string, room int) string {
	if len(text) <= room && plainID.MatchString(text) && !notPlain.MatchString(text) {
		return text
	}
	sum := sha256.Sum256([]byte(text))
	return "sha256-" + hex.EncodeToString(sum[:16])
}

// placeholder: factories ship every unit of some adapters with the same serial
// number, such as 0001 for the CP2102.
func placeholder(serial string) bool {
	s := strings.ToLower(serial)
	return strings.Trim(s, s[:1]) == "" || strings.Trim(s, "0") == "1" ||
		(len(s) >= 4 && (strings.HasPrefix("0123456789abcdef", s) || strings.HasPrefix("123456789abcdef", s) || s == "1234567890"))
}

func (a attached) withInterface(id string) string {
	if a.iface >= 0 {
		return fmt.Sprintf("%s:if%d", id, a.iface)
	}
	return id
}

// hardwareID is empty for a device that can't be told from others of its model.
func (a attached) hardwareID() string {
	serial := strings.TrimSpace(a.serial)
	if !a.usb || serial == "" || placeholder(serial) {
		return ""
	}
	const around = len("0000:0000:") + len(":if255")
	return a.withInterface(fmt.Sprintf("%04x:%04x:%s", a.vendor, a.product, idPart(serial, maxID-around)))
}

func (a attached) physicalPortID() string {
	if a.socket == "" {
		return ""
	}
	const around = len("port:") + len(":if255")
	return a.withInterface("port:" + idPart(a.socket, maxID-around))
}

// identify gives every port its IDs. Two devices that claim the same identity
// both lose it. The caller has s.mu.
func (s *System) identify(found []attached) []PortInfo {
	hardware, physical := map[string]int{}, map[string]int{}
	for _, a := range found {
		hardware[a.hardwareID()]++
		physical[a.physicalPortID()]++
	}
	sessions := map[string]string{}
	out := make([]PortInfo, 0, len(found))
	for _, a := range found {
		p := PortInfo{Name: a.name, Path: a.path, Label: a.label, USB: a.usb, VendorID: a.vendor, ProductID: a.product, Serial: a.serial}
		if id := a.hardwareID(); id != "" && hardware[id] == 1 {
			p.ID, p.Persistable = id, true
		} else {
			key := a.path + "\x00" + a.attachment
			if p.ID = s.sessions[key]; p.ID == "" {
				p.ID = "session:" + strings.ToLower(rand.Text())
			}
			sessions[key] = p.ID
		}
		if id := a.physicalPortID(); physical[id] == 1 {
			p.PhysicalPortID = id
		}
		out = append(out, p)
	}
	s.sessions = sessions // the others were unplugged
	return out
}
