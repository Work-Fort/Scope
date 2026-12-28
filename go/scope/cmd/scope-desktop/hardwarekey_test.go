// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"encoding/json"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

// The page gives an ID and gets a word. Until a service is connected, nothing runs.
func TestThePageGetsOneWordAboutAHardwareKey(t *testing.T) {
	var shown []string
	answer, err := hardwareKeys(t.TempDir(), hardwarekey.NotConnected{}, func(c *hardwarekey.Ceremony, id hardwarekey.RequestID) {
		shown = append(shown, id.String())
		if _, err := c.Prepare(id, 0); err == nil {
			t.Error("a request without a service")
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, x := range []struct{ command, args, want, fails string }{
		{"hardware_key_status", `{"requestId":"req_1"}`, `"none"`, ""},
		{"hardware_key_open", `{"requestId":"req_1"}`, `null`, ""},
		{"hardware_key_status", `{"requestId":"req_1"}`, `"service"`, ""},
		{"hardware_key_open", `{"requestId":"../req"}`, `null`, "rejected"},
		{"hardware_key_open", `{}`, `null`, "rejected"},
		{"hardware_key_open", ``, `null`, "invalid arguments"},
	} {
		got, err := answer(t.Context(), x.command, json.RawMessage(x.args))
		text, _ := json.Marshal(got)
		if string(text) != x.want || (err == nil) != (x.fails == "") || err != nil && err.Error() != x.fails {
			t.Errorf("%s %s: %s, %v", x.command, x.args, text, err)
		}
	}
	if len(shown) != 1 || shown[0] != "req_1" {
		t.Errorf("shown: %q", shown)
	}
}
