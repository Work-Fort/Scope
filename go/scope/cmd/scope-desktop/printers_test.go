// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/printerbridge"
)

const (
	printerHost   = "192.0.2.7"
	printerSerial = "F01TESTSERIAL01"
)

// The main page runs the interfaces of the fort's services: it can show the window, and
// take control away.
func TestMainPageCantPairOrAllowControl(t *testing.T) {
	a := parts(t)
	can := a.host.Bootstrap().Capabilities
	for _, c := range printerCommands {
		if slices.Contains(can, c) != hasDeviceBridge {
			t.Errorf("%s offered: %t", c, !hasDeviceBridge)
		}
	}
	for _, c := range printerWindowCommands {
		if slices.Contains(can, c) {
			t.Errorf("the main page may call %s", c)
		}
		if _, err := a.answer(t.Context(), c, json.RawMessage(`{"storage":[]}`)); err == nil {
			t.Errorf("%s was answered", c)
		}
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s could be given to the main page", c)
				}
			}()
			a.route([]string{c}, a.answer)
		}()
	}
	if !hasDeviceBridge {
		return
	}
	for _, c := range printerWindowCommands {
		if _, err := a.printers.invokeMain(t.Context(), c, json.RawMessage(`{"storage":[]}`)); err == nil {
			t.Errorf("%s was answered as the main page's", c)
		}
	}
	for _, args := range []string{``, `{}`, `{"id":"prn_1"}`, `{"id":"prn_1","enabled":"yes"}`} {
		for _, c := range []string{"printers_share", "printers_control"} {
			if _, err := a.printers.invokeMain(t.Context(), c, json.RawMessage(args)); err == nil {
				t.Errorf("%s took %q", c, args)
			}
		}
	}
	s, err := a.printers.serve(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	window, main := s.Bootstrap(), a.host.Bootstrap()
	if !slices.Equal(window.Capabilities, printerWindowCommands) || window.Origin == main.Origin || window.Token == main.Token {
		t.Errorf("the window's server: %v", window.Capabilities)
	}
}

// pairedPrinters has one printer that is shared with the fort "home".
func pairedPrinters(t *testing.T) *printerbridge.Bridge {
	dir := t.TempDir()
	file := `{"version":1,"printers":[{"id":"prn_1","name":"Workshop","host":"` + printerHost + `","serial":"` + printerSerial +
		`","client_id":"c","shared":true,"fort":"home","allow_control":false}]}`
	if err := os.WriteFile(filepath.Join(dir, "printers.json"), []byte(file), 0o600); err != nil {
		t.Fatal(err)
	}
	return printerbridge.New(printerbridge.Options{Dir: dir})
}

// What the main page gets has neither the address nor the serial number, and asking for
// control gives none.
func TestMainPageGetsNoPrinterSecret(t *testing.T) {
	p := printers{bridge: pairedPrinters(t)}
	got, err := p.invokeMain(t.Context(), "printers_status", nil)
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	if s := string(b); !strings.Contains(s, "Workshop") || strings.Contains(s, printerHost) || strings.Contains(s, printerSerial) {
		t.Errorf("the main page gets %s", s)
	}
}

func TestControlIsForTheFortInTheWindow(t *testing.T) {
	b := pairedPrinters(t)
	ask, err := b.Ask("prn_1")
	if err != nil {
		t.Fatal(err)
	}
	closed := 0
	w := &printerWindow{bridge: b, ask: &ask, theme: func(context.Context) string { return "light" }, close: func() { closed++ }}
	invoke := func(command, args string) (any, error) { return w.invoke(t.Context(), command, json.RawMessage(args)) }
	control := func() bool { return b.Status().Printers[0].AllowControl }

	state, err := invoke("printer_window_state", "")
	if s, ok := state.(printerWindowState); err != nil || !ok || s.Theme != "light" || s.Control == nil || s.Control.Name != "Workshop" || s.Control.FortName != "home" {
		t.Errorf("state: %+v, %v", state, err)
	}
	for command, args := range map[string]string{
		"printer_window_add":   `{"host":"192.0.2.8","name":"x","access_code":"y"}`, // another window's
		"printer_window_find":  ``,
		"printer_window_allow": `{"storage":[],"fort":"other"}`,
		"printers_control":     `{"id":"prn_1","enabled":true}`,
	} {
		if _, err := invoke(command, args); err == nil {
			t.Errorf("%s %s was answered", command, args)
		}
	}
	if got, err := invoke("printer_window_allow", `{"storage":["not an address"]}`); err != nil || got != (printerProblem{"storage"}) || control() || closed != 0 {
		t.Errorf("a bad address: %v, %v, control %t, closed %d", got, err, control(), closed)
	}
	// Meanwhile the main page shares it with another fort.
	if err := b.Unshare("prn_1"); err != nil {
		t.Fatal(err)
	}
	if err := b.Share("prn_1", "other"); err != nil {
		t.Fatal(err)
	}
	if _, err := invoke("printer_window_allow", `{"storage":[]}`); err == nil || control() {
		t.Errorf("another fort got control: %v", err)
	}
	if err := b.Share("prn_1", "home"); err != nil {
		t.Fatal(err)
	}
	if got, err := invoke("printer_window_allow", `{"storage":[]}`); err != nil || got != (printerProblem{}) || !control() || closed != 1 {
		t.Errorf("allowed: %v, %v, control %t, closed %d", got, err, control(), closed)
	}
}
