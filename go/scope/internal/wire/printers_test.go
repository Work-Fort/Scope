// SPDX-License-Identifier: Apache-2.0

package wire

import (
	"strings"
	"testing"
)

func TestReadPrinterFrame(t *testing.T) {
	for name, c := range map[string]struct {
		frame                   string
		session                 string
		command, unknown, fails bool
	}{
		"a welcome":                        {frame: `{"welcome":{"ws_session_id":"s1","printer_id":"p1"}}`, session: "s1"},
		"a later welcome":                  {frame: `{"welcome":{"ws_session_id":"s1","printer_id":"p1","motd":"hi"}}`, session: "s1"},
		"a welcome without a session":      {frame: `{"welcome":{"printer_id":"p1"}}`, fails: true},
		"a command":                        {frame: `{"command":{"command_id":"c1","pause":{}}}`, command: true},
		"a command with an unknown field":  {frame: `{"command":{"command_id":"c1","pause":{},"only_if":"idle"}}`, command: true, unknown: true},
		"a command with an unknown detail": {frame: `{"command":{"command_id":"c1","cancel":{"only_if":"idle"}}}`, command: true, unknown: true},
		"a command with an unknown verb":   {frame: `{"command":{"command_id":"c1","move_axis":{"x":1}}}`, command: true, unknown: true},
		"a command without a verb":         {frame: `{"command":{"command_id":"c1"}}`, command: true, unknown: true},
		"something later":                  {frame: `{"news":{"url":"x"}}`},
		"no JSON":                          {frame: `https://signed.example/?sig=secret`, fails: true},
	} {
		f, err := ReadPrinterFrame([]byte(c.frame))
		if (err != nil) != c.fails || (err != nil && strings.Contains(err.Error(), "secret")) {
			t.Errorf("%s: %v", name, err)
			continue
		}
		if !c.fails && (f.Session != c.session || (f.Command != nil) != c.command || f.Unknown != c.unknown) {
			t.Errorf("%s: %+v", name, f)
		}
	}
}
