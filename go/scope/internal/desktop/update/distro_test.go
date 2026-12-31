// SPDX-License-Identifier: Apache-2.0

package update

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
)

const (
	archRelease    = "NAME=\"Arch Linux\"\nPRETTY_NAME=\"Arch Linux\"\nID=arch\nBUILD_ID=rolling\n"
	omarchyRelease = "NAME=\"Omarchy\"\nPRETTY_NAME=\"Omarchy\"\nID=omarchy\nID_LIKE=arch\n"
)

func osRelease(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "os-release")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// onPath finds only these programs.
func onPath(names ...string) func(string) (string, error) {
	return func(name string) (string, error) {
		if slices.Contains(names, name) {
			return "/usr/bin/" + name, nil
		}
		return "", exec.ErrNotFound
	}
}

func wantCommand(t *testing.T, got *Command, command, caption string) {
	t.Helper()
	if got == nil || got.Command != command || got.Caption != caption {
		t.Errorf("%+v, want %q %q", got, command, caption)
	}
}

func TestArchWithParuGetsTheParuCommand(t *testing.T) {
	wantCommand(t, linuxCommand(osRelease(t, archRelease), onPath("paru", "yay")),
		"paru -S workfort", "Run in a terminal (Arch Linux):")
}

func TestOmarchyWithParuIsNamedInTheCaption(t *testing.T) {
	wantCommand(t, linuxCommand(osRelease(t, omarchyRelease), onPath("paru")),
		"paru -S workfort", "Run in a terminal (Omarchy):")
}

func TestArchWithOnlyYayGetsTheYayCommand(t *testing.T) {
	wantCommand(t, linuxCommand(osRelease(t, archRelease), onPath("yay")),
		"yay -S workfort", "Run in a terminal (Arch Linux):")
}

func TestArchWithoutAnAURHelperGetsNoCommand(t *testing.T) {
	if c := linuxCommand(osRelease(t, archRelease), onPath("pacman")); c != nil {
		t.Errorf("%+v", c)
	}
}

func TestDistributionsMadeFromArchGetTheCommand(t *testing.T) {
	for content, caption := range map[string]string{
		"NAME=\"CachyOS Linux\"\nID=cachyos\nID_LIKE=arch\n":               "Run in a terminal (CachyOS Linux):",
		"NAME='Garuda Linux'\nID=garuda\nID_LIKE=\"other arch\"\n":         "Run in a terminal (Garuda Linux):",
		"# NAME=no\r\nPRETTY_NAME=\"A \\\"B\\\"\"\r\nID=x\r\nID_LIKE=arch": "Run in a terminal (A \"B\"):",
		"ID=\"arch\"\n": "Run in a terminal:",
	} {
		wantCommand(t, linuxCommand(osRelease(t, content), onPath("paru")), "paru -S workfort", caption)
	}
}

func TestUbuntuAndFedoraGetNoCommand(t *testing.T) {
	for _, content := range []string{
		"NAME=\"Ubuntu\"\nID=ubuntu\nID_LIKE=debian\n",
		"NAME=\"Fedora Linux\"\nID=fedora\n",
	} {
		if c := linuxCommand(osRelease(t, content), onPath("paru", "yay")); c != nil {
			t.Errorf("%q: %+v", content, c)
		}
	}
}

func TestAMissingOrUnknownOSReleaseGetsNoCommand(t *testing.T) {
	for name, path := range map[string]string{
		"missing":    filepath.Join(t.TempDir(), "none"),
		"unreadable": t.TempDir(), // a folder
		"empty":      osRelease(t, ""),
		"garbage":    osRelease(t, "arch\n=arch\n\"\n"),
		"not a word": osRelease(t, "NAME=Arch\nID=archaic\nID_LIKE=\"monarch search\"\n"),
	} {
		if c := linuxCommand(path, onPath("paru", "yay")); c != nil {
			t.Errorf("%s: %+v", name, c)
		}
	}
}

func TestThePageReadsTheUpdateCommand(t *testing.T) {
	r := newRig(t.TempDir(), &github{status: 200, body: newer}, &Launch{})
	r.o.OSRelease, r.o.LookPath = osRelease(t, omarchyRelease), onPath("paru")
	data, err := json.Marshal(r.call(t, "check_for_app_update", ""))
	if err != nil {
		t.Fatal(err)
	}
	want := `"update_command":{"command":"paru -S workfort","caption":"Run in a terminal (Omarchy):"}`
	if runtime.GOOS != "linux" {
		want = `"update_command":null`
	}
	if !strings.Contains(string(data), want) {
		t.Errorf("%s", data)
	}
}
