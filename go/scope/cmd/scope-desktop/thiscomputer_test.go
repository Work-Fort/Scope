// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"encoding/json"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
	"github.com/Work-Fort/Scope/go/scope/internal/thiscomputer"
)

// The main page runs the interfaces of the Forts' services. None of them may let a Fort
// manage this computer, or restart it.
func TestMainPageCantEnroll(t *testing.T) {
	a := parts(t)
	can := a.host.Bootstrap().Capabilities
	for _, c := range computerCommands {
		if !slices.Contains(can, c) {
			t.Errorf("%s isn't offered", c)
		}
	}
	for _, c := range slices.Concat(enrollCommands, noticeCommands) {
		if slices.Contains(can, c) {
			t.Errorf("the main page may call %s", c)
		}
		for _, args := range []string{`{}`, `{"fort":"default","code":"7K3M9QWX2RTB"}`} {
			if _, err := a.answer(t.Context(), c, json.RawMessage(args)); err == nil {
				t.Errorf("%s was answered", c)
			}
			if _, err := a.computer.invokeMain(t.Context(), c, json.RawMessage(args)); err == nil {
				t.Errorf("%s was answered as the main page's", c)
			}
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
	for _, c := range can {
		if strings.HasPrefix(c, "enroll_") || strings.HasPrefix(c, "restart_notice") || strings.HasPrefix(c, "this_computer_") && !slices.Contains(computerCommands, c) {
			t.Errorf("unexpected %s", c)
		}
	}
	// Without a Fort with Devices there is nothing to enroll in, and so no window.
	if _, err := a.answer(t.Context(), "this_computer_enroll_open", nil); err == nil {
		t.Error("it opens the window")
	}

	if err := a.computer.serveEnroll(); err != nil {
		t.Fatal(err)
	}
	if err := a.computer.serveNotice(); err != nil {
		t.Fatal(err)
	}
	main := a.host.Bootstrap()
	for commands, s := range map[*[]string]*loopback.Server{&enrollCommands: a.computer.enroll.server, &noticeCommands: a.computer.notice.server} {
		if w := s.Bootstrap(); !slices.Equal(w.Capabilities, *commands) || w.Origin == main.Origin || w.Token == main.Token {
			t.Errorf("the window's server: %v", w.Capabilities)
		}
	}
	w := &enrollWindow{t: &a.computer, enrolling: a.computer.computer.Enrolling(), open: t.Context()}
	for _, args := range []string{``, `{"fort":"elsewhere"}`, `{"fort":"default","command":"id"}`} {
		if got, err := w.invoke(t.Context(), "enroll_window_enroll", json.RawMessage(args)); err == nil {
			t.Errorf("%s: %v", args, got)
		}
	}
}

func TestThisComputerStatus(t *testing.T) {
	a := parts(t)
	got, err := a.answer(t.Context(), "this_computer_status", nil)
	s, ok := got.(thiscomputer.Status)
	if err != nil || !ok || s.CanEnroll || (s.State == thiscomputer.Unsupported) != (runtime.GOOS != "linux") {
		t.Error(got, err)
	}
}

func TestReminder(t *testing.T) {
	var r reminder
	at := time.Now()
	for i, v := range []struct {
		key  string
		left time.Duration
		show bool
	}{
		{"", 0, false}, {"a", time.Hour, true}, {"a", 50 * time.Minute, false}, {"a", 15 * time.Minute, true}, {"a", 10 * time.Minute, false},
		{"a", 30 * time.Second, true}, {"a", 10 * time.Second, false}, {"b", 10 * time.Hour, true}, {"", 0, false}, {"b", time.Hour, true},
	} {
		if show, _ := r.next(v.key, at, at.Add(-v.left)); show != v.show {
			t.Errorf("%d: %t", i, show)
		}
	}
}
