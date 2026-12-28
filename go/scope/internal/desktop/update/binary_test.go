// SPDX-License-Identifier: Apache-2.0

//go:build unix

package update

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop"
)

func program(t *testing.T, path, content string) {
	t.Helper()
	// As package managers do: written beside the old file, then moved over it.
	if err := os.WriteFile(path+".new", []byte(content), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(path+".new", path); err != nil {
		t.Fatal(err)
	}
}

func installed(t *testing.T) *binary {
	path := filepath.Join(t.TempDir(), "workfort")
	program(t, path, "old")
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	id, _ := idOf(info)
	return &binary{path, id}
}

func TestOnlyAnotherProgramIsAnUpdate(t *testing.T) {
	b := installed(t)
	check := func(what string, want bool) {
		t.Helper()
		if b.replaced() != want {
			t.Error(what)
		}
	}
	check("same file", false)
	program(t, b.path, "newer")
	check("replaced", true)
	os.Chmod(b.path, 0o644)
	check("can't run", false)
	os.Remove(b.path)
	check("uninstalled", false)
	os.Mkdir(b.path, 0o755)
	check("not a file", false)
}

func TestTheRunningProgramIsRecorded(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	if l := Record(false); l.binary == nil || l.binary.path != exe || l.binary.replaced() {
		t.Errorf("%+v", l.binary)
	}
	if l := Record(true); l.binary != nil || l.command() != nil {
		t.Error("a developer's build is never updated")
	}
}

func TestAChangeIsReportedOnceAndRestarts(t *testing.T) {
	b := installed(t)
	r := newRig(t.TempDir(), &github{}, &Launch{binary: b, args: []string{"--background"}})
	if r.refreshBinary() || r.Restart() == nil || r.Restarting() || r.quits != 0 {
		t.Error("restarted without an update")
	}
	program(t, b.path, "newer")
	for range 2 {
		if v, err := r.Invoke(t.Context(), "get_binary_updated", nil); v != true || err != nil {
			t.Error(v, err)
		}
	}
	r.visible = true
	if _, err := r.Invoke(t.Context(), "restart_workfort", nil); err != nil || !r.Restarting() || r.quits != 1 {
		t.Error(err, r.quits)
	}
	if args := r.o.Launch.command().Args[1:]; !slices.Equal(args, []string{"--background", desktop.ShowFlag}) {
		t.Errorf("an open window comes back: %q", args)
	}
	os.Remove(b.path)
	r.refreshBinary()
	if want := []string{binaryEvent + " true", binaryEvent + " false"}; !slices.Equal(r.events, want) {
		t.Errorf("%q", r.events)
	}
	if want := []string{"restart true", "restart false"}; !slices.Equal(r.entries, want) {
		t.Errorf("%q", r.entries)
	}
}

func TestTheNewProgramStartsAsTheOldOneDid(t *testing.T) {
	b := installed(t)
	program(t, b.path, "#!/bin/sh\necho \"new $* $KEEP$XDG_ACTIVATION_TOKEN$DESKTOP_STARTUP_ID\"\n")
	l := &Launch{binary: b, args: []string{"--background", desktop.ShowFlag}, env: []string{"KEEP=1", "XDG_ACTIVATION_TOKEN=used", "DESKTOP_STARTUP_ID=used"}}
	if out, err := l.command().Output(); err != nil || string(out) != "new --background 1\n" {
		t.Errorf("%s %v", out, err)
	}
	// Without --background the window shows anyway.
	l.args = nil
	l.show.Store(true)
	if args := l.command().Args[1:]; len(args) != 0 {
		t.Errorf("%q", args)
	}
}
