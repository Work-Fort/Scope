// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLinuxVersion(t *testing.T) {
	file := filepath.Join(t.TempDir(), "os-release")
	if got := linuxVersion(file); got != "" {
		t.Errorf("without the file: %q", got)
	}
	for text, want := range map[string]string{
		"NAME=\"Fedora Linux\"\nVERSION_ID=43\nPRETTY_NAME=\"Fedora Linux 43\"\n": "Fedora Linux 43",
		"NAME=\"Arch Linux\"\nPRETTY_NAME=\"Arch Linux\"\nBUILD_ID=rolling\n":     "Arch Linux",
		"NAME=Plain\n": "Plain",
	} {
		if err := os.WriteFile(file, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		if got := linuxVersion(file); got != want {
			t.Errorf("%q: %q, want %q", text, got, want)
		}
	}
}
