// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
)

// The macOS keychain is reached through /usr/bin/security, which works without
// cgo. These parts of it have no macOS in them, so every platform tests them.

// maxSecurityLine is a little less than what `security -i` reads as one command.
const maxSecurityLine = 4000

// securitySetCommand is a line for the standard input of `security -i`: in the
// arguments every program of the machine could read the value. It is in hex, so
// nothing needs quotes.
func securitySetCommand(service, key, value string) (string, error) {
	for _, r := range service + key {
		if !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune(".-_", r)) {
			return "", errors.New("the name of the secret has unexpected characters")
		}
	}
	if value == "" {
		return "", errors.New("the value is empty")
	}
	line := fmt.Sprintf("add-generic-password -U -s %s -a %s -X %s\n", service, key, hex.EncodeToString([]byte(value)))
	if len(line) > maxSecurityLine {
		return "", errors.New("the value is too long for the security tool")
	}
	return line, nil
}

// securityPassword reads what `find-generic-password -g` prints: `password:
// "text"`, or `password: 0x6869  "text"` in hex when the value is more than
// printable ASCII. `-w` prints the hex too, but without saying so.
func securityPassword(out string) (string, error) {
	for line := range strings.Lines(out) {
		v, ok := strings.CutPrefix(strings.TrimRight(line, "\r\n"), "password: ")
		if !ok {
			continue
		}
		if h, ok := strings.CutPrefix(v, "0x"); ok {
			h, _, _ = strings.Cut(h, " ")
			b, err := hex.DecodeString(h)
			if err != nil {
				return "", errors.New("the security tool printed an unknown format")
			}
			return string(b), nil
		}
		if len(v) >= 2 && v[0] == '"' && v[len(v)-1] == '"' {
			return v[1 : len(v)-1], nil
		}
	}
	if strings.Contains(out, "password:") {
		return "", nil
	}
	return "", errors.New("the security tool printed no password")
}
