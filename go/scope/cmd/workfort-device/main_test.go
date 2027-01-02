// SPDX-License-Identifier: Apache-2.0

//go:build linux

package main

import (
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/deviced"
)

func TestCommands(t *testing.T) {
	never := func() *deviced.Enroller { t.Error("it goes on"); return nil }
	for _, c := range []struct {
		args string
		root bool
		code int
		says string
	}{
		{"--version", false, 0, "workfort-device dev\n"},
		{"--help", false, 0, usage + "\n"},
		{"", true, 2, usage + "\n"},
		{"enroll home.example", false, 1, "Please run this with sudo.\n"},
		{"enroll-from-desktop", false, 1, "Please run this with sudo.\n"},
		{"serve", false, 1, "Please run this with sudo.\n"},
		// A code is no argument, and nobody here ends an enrollment.
		{"enroll home.example 7K3M9QWX2RTB", true, 2, usage + "\n"},
		{"enroll --code=7K3M9QWX2RTB", true, 2, usage + "\n"},
		{"enroll-from-desktop home.example", true, 2, usage + "\n"},
		{"unenroll", true, 2, usage + "\n"},
		{"release", true, 2, usage + "\n"},
		{"restart", true, 2, usage + "\n"},
	} {
		var out strings.Builder
		if code := run(t.Context(), strings.Fields(c.args), c.root, deviced.Terminal{In: strings.NewReader(""), Out: &out}, never); code != c.code || out.String() != c.says {
			t.Errorf("%q: %d %q", c.args, code, out.String())
		}
	}
}
