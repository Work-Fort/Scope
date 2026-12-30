// SPDX-License-Identifier: Apache-2.0

package serialbridge

import (
	"encoding/xml"
	"fmt"
	"io"
	"strconv"
	"strings"
)

// parsePlist reads an XML property list into map[string]any, []any, string and
// uint64; other values become nil.
func parsePlist(r io.Reader) (any, error) {
	d := xml.NewDecoder(r)
	for {
		token, err := d.Token()
		if err != nil {
			return nil, err
		}
		if start, ok := token.(xml.StartElement); ok && start.Name.Local != "plist" {
			return plistValue(d, start, 0)
		}
	}
}

func plistValue(d *xml.Decoder, start xml.StartElement, depth int) (any, error) {
	if depth > 500 {
		return nil, fmt.Errorf("property list is nested too deeply")
	}
	switch start.Name.Local {
	case "dict", "array":
		dict, list, key := map[string]any{}, []any{}, ""
		for {
			token, err := d.Token()
			if err != nil {
				return nil, err
			}
			switch token := token.(type) {
			case xml.EndElement:
				if start.Name.Local == "dict" {
					return dict, nil
				}
				return list, nil
			case xml.StartElement:
				if token.Name.Local == "key" {
					key = ""
					if err := d.DecodeElement(&key, &token); err != nil {
						return nil, err
					}
					continue
				}
				value, err := plistValue(d, token, depth+1)
				if err != nil {
					return nil, err
				}
				dict[key] = value
				list = append(list, value)
			}
		}
	case "string", "integer":
		var text string
		if err := d.DecodeElement(&text, &start); err != nil {
			return nil, err
		}
		if start.Name.Local == "string" {
			return text, nil
		}
		n, err := strconv.ParseUint(strings.TrimSpace(text), 0, 64)
		if err != nil {
			return nil, nil // negative
		}
		return n, nil
	}
	return nil, d.Skip()
}

// macPorts finds the serial ports in what "ioreg -a -l -r -c IOUSBHostDevice"
// prints: the USB devices, each with everything below it.
func macPorts(plist io.Reader) (map[string]attached, error) {
	tree, err := parsePlist(plist)
	if err == io.EOF {
		return nil, nil // no USB devices
	}
	if err != nil {
		return nil, err
	}
	out := map[string]attached{}
	var walk func(node any, above attached, iface int)
	walk = func(node any, above attached, iface int) {
		if list, ok := node.([]any); ok {
			for _, n := range list {
				walk(n, above, iface)
			}
			return
		}
		n, _ := node.(map[string]any)
		text := func(names ...string) string {
			for _, name := range names {
				if s, _ := n[name].(string); s != "" {
					return s
				}
			}
			return ""
		}
		children, _ := n["IORegistryEntryChildren"].([]any)
		// Interfaces repeat their device's idVendor.
		if number, ok := n["bInterfaceNumber"].(uint64); ok {
			iface = int(number)
		} else if vendor, ok := n["idVendor"].(uint64); ok {
			product, _ := n["idProduct"].(uint64)
			above = attached{
				usb: true, vendor: uint16(vendor), product: uint16(product), iface: -1,
				serial: text("USB Serial Number", "kUSBSerialNumberString"),
				label:  text("USB Product Name", "kUSBProductString"),
			}
			if location, ok := n["locationID"].(uint64); ok {
				above.socket = fmt.Sprintf("%08x", location)
			}
			if entry, ok := n["IORegistryEntryID"].(uint64); ok {
				above.attachment = strconv.FormatUint(entry, 10) // new each time
			}
			iface = -1
			interfaces := 0
			for _, c := range children {
				if c, _ := c.(map[string]any); c["bInterfaceNumber"] != nil {
					interfaces++
				}
			}
			if interfaces > 1 {
				above.iface = 0 // of the interface below
			}
		}
		if path := text("IOCalloutDevice"); path != "" && above.usb {
			port := above
			if port.iface >= 0 {
				port.iface = iface
			}
			out[path] = port
		}
		walk(children, above, iface)
	}
	walk(tree, attached{}, -1)
	return out, nil
}
