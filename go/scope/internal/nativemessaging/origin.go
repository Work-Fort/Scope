// SPDX-License-Identifier: Apache-2.0

package nativemessaging

import (
	"fmt"
	"net/netip"
	"strconv"
	"strings"
)

// isOrigin: s is the origin of a web address exactly as browsers write it: lowercase,
// without the default port, and nothing after the port.
func isOrigin(s string) bool {
	scheme, rest, ok := strings.Cut(s, "://")
	if !ok || scheme != "https" && scheme != "http" {
		return false
	}
	host, port := rest, ""
	if i := strings.LastIndexByte(rest, ':'); i > strings.LastIndexByte(rest, ']') {
		host, port = rest[:i], rest[i+1:]
		n, err := strconv.ParseUint(port, 10, 16)
		if err != nil || strconv.FormatUint(n, 10) != port || scheme == "https" && n == 443 || scheme == "http" && n == 80 {
			return false
		}
	}
	if inner, ok := strings.CutPrefix(host, "["); ok {
		inner, ok = strings.CutSuffix(inner, "]")
		a, err := netip.ParseAddr(inner)
		if !ok || err != nil || !a.Is6() || a.Zone() != "" {
			return false
		}
		if a.Is4In6() { // which browsers write in hexadecimal
			b := a.As16()
			return inner == fmt.Sprintf("::ffff:%x:%x", uint16(b[12])<<8|uint16(b[13]), uint16(b[14])<<8|uint16(b[15]))
		}
		return inner == a.String()
	}
	if host == "" {
		return false
	}
	for _, c := range []byte(host) {
		if c <= ' ' || c >= 0x7f || c >= 'A' && c <= 'Z' || strings.IndexByte(`#/:<>?@[\]^|%`, c) >= 0 {
			return false
		}
	}
	// A host whose last label is a number is an IPv4 address, or no host at all.
	labels := strings.Split(strings.TrimSuffix(host, "."), ".")
	last := labels[len(labels)-1]
	hex, isHex := strings.CutPrefix(last, "0x")
	if last != "" && strings.Trim(last, "0123456789") == "" || isHex && strings.Trim(hex, "0123456789abcdef") == "" {
		a, err := netip.ParseAddr(host)
		return err == nil && a.Is4()
	}
	return true
}
