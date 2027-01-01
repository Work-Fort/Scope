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
		if _, err := a.printers.invokeMain(t.Context(), "printers_share", json.RawMessage(args)); err == nil {
			t.Errorf("printers_share took %q", args)
		}
	}
	s, err := a.printers.serve(taskAdd, printerbridge.Asked{})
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

// Each window answers the commands of its own task only, and there is none to trust another
// device while the paired one answers, or for what a printer that isn't shared can do.
func TestPrinterWindowTasks(t *testing.T) {
	b := pairedPrinters(t)
	ask, err := b.Ask("prn_1")
	if err != nil {
		t.Fatal(err)
	}
	for task, commands := range map[printerTask][]string{
		taskAdd: {"printer_window_find", "printer_window_add"}, taskEdit: {"printer_window_edit"},
		taskCode: {"printer_window_code", "printer_window_save_code"}, taskReconnect: {"printer_window_reconnect"},
	} {
		w := &printerWindow{bridge: b, task: task, ask: ask, open: t.Context(), close: func() { t.Errorf("%s: closed", task) }}
		for _, c := range printerWindowCommands {
			if slices.Contains(commands, c) || c == "printer_window_state" || c == "printer_window_close" {
				continue
			}
			if _, err := w.invoke(t.Context(), c, json.RawMessage(`{"access_code":"K7M2QX9P"}`)); err == nil || err.Error() != "this window is for something else" {
				t.Errorf("%s: %s: %v", task, c, err)
			}
		}
	}
	if taskReconnect.fits(ask) == nil || taskEdit.fits(ask) != nil || taskCode.fits(ask) != nil {
		t.Error("a shared printer that is connecting")
	}
	ask.State = printerbridge.PrinterChanged
	if err := taskReconnect.fits(ask); err != nil {
		t.Error(err)
	}
	if err := b.Unshare("prn_1"); err != nil {
		t.Fatal(err)
	}
	if ask, err = b.Ask("prn_1"); err != nil || taskEdit.fits(ask) == nil || taskCode.fits(ask) != nil {
		t.Errorf("not shared: %+v, %v", ask, err)
	}
}

// The fort's own interface asked for the window for an access code. The app decides, and
// looks at the fort that it shows.
func TestCredentialsRequestIsNoAuthority(t *testing.T) {
	p := printers{app: parts(t), bridge: pairedPrinters(t)}
	if main := p.app.host.Main(); main == "home" {
		t.Fatal("the app shows the printer's fort")
	}
	for _, id := range []string{"prn_1", "prn_2", ""} {
		args, err := json.Marshal(map[string]string{"id": id})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := p.invokeMain(t.Context(), "printers_credentials", args); err == nil || p.window != nil || p.server != nil {
			t.Errorf("%q opened a window: %v", id, err)
		}
	}
}

func TestControlIsForTheFortInTheWindow(t *testing.T) {
	b := pairedPrinters(t)
	ask, err := b.Ask("prn_1")
	if err != nil {
		t.Fatal(err)
	}
	closed := 0
	w := &printerWindow{bridge: b, task: taskEdit, ask: ask, open: t.Context(), theme: func(context.Context) string { return "light" }, close: func() { closed++ }}
	invoke := func(command, args string) (any, error) { return w.invoke(t.Context(), command, json.RawMessage(args)) }
	control := func() bool { return b.Status().Printers[0].AllowControl }

	state, err := invoke("printer_window_state", "")
	if s, ok := state.(printerWindowState); err != nil || !ok || s.Theme != "light" || s.Task != taskEdit || s.Printer == nil || s.Printer.Name != "Workshop" || s.Printer.FortName != "home" || s.Printer.Control {
		t.Errorf("state: %+v, %v", state, err)
	}
	for command, args := range map[string]string{
		"printer_window_add":  `{"host":"192.0.2.8","name":"x","access_code":"y"}`, // another window's
		"printer_window_find": ``,
		"printer_window_edit": `{"allow_control":true,"storage":[],"fort":"other"}`,
		"printers_edit":       `{"id":"prn_1"}`,
	} {
		if _, err := invoke(command, args); err == nil {
			t.Errorf("%s %s was answered", command, args)
		}
	}
	if got, err := invoke("printer_window_edit", `{"allow_control":true,"storage":["not an address"]}`); err != nil || got != (printerProblem{"storage"}) || control() || closed != 0 {
		t.Errorf("a bad address: %v, %v, control %t, closed %d", got, err, control(), closed)
	}
	// Meanwhile the main page shares it with another fort.
	if err := b.Unshare("prn_1"); err != nil {
		t.Fatal(err)
	}
	if err := b.Share("prn_1", "other"); err != nil {
		t.Fatal(err)
	}
	if _, err := invoke("printer_window_edit", `{"allow_control":true,"storage":[]}`); err == nil || control() {
		t.Errorf("another fort got control: %v", err)
	}
	if err := b.Share("prn_1", "home"); err != nil {
		t.Fatal(err)
	}
	if got, err := invoke("printer_window_edit", `{"allow_control":true,"storage":[]}`); err != nil || got != (printerProblem{}) || !control() || closed != 1 {
		t.Errorf("allowed: %v, %v, control %t, closed %d", got, err, control(), closed)
	}
	if _, err := invoke("printer_window_edit", `{"storage":[]}`); err == nil || !control() {
		t.Errorf("without a choice: %v, control %t", err, control())
	}
	if got, err := invoke("printer_window_edit", `{"allow_control":false,"storage":[]}`); err != nil || got != (printerProblem{}) || control() || closed != 2 {
		t.Errorf("watch only: %v, %v, control %t, closed %d", got, err, control(), closed)
	}
}
