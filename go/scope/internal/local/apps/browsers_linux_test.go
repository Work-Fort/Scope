// SPDX-License-Identifier: Apache-2.0

package apps

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
)

func TestOpensTheChosenBrowser(t *testing.T) {
	dir := t.TempDir()
	bin, got := filepath.Join(dir, "bin"), filepath.Join(dir, "got")
	files := map[string]string{
		"bin/xdg-settings":                     "#!/bin/sh\necho firefox.desktop\n",
		"bin/my-firefox":                       "#!/bin/sh\nprintf '%s|' \"$#\" \"$1\" \"$APPDIR\" > " + got + "\n",
		"share/applications/firefox.desktop":   "[Desktop Entry]\nExec=my-firefox %u\n",
		"app/usr/bin/my-firefox":               "#!/bin/sh\nexit 1\n",
		"share/applications/chromium.desktop":  "[Desktop Entry]\nExec=missing-program %u\n",
		"share/applications/not-known.desktop": "[Desktop Entry]\nExec=x\n",
	}
	for name, body := range files {
		p := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	// The end of the browser is seen through a FIFO, so nothing here sleeps.
	if err := syscall.Mkfifo(got, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", dir)
	t.Setenv("XDG_DATA_HOME", filepath.Join(dir, "share"))
	t.Setenv("XDG_DATA_DIRS", filepath.Join(dir, "none"))
	// As inside an AppImage, whose own programs must not be taken.
	t.Setenv("APPDIR", filepath.Join(dir, "app"))
	t.Setenv("PATH", filepath.Join(dir, "app/usr/bin")+":"+bin+":/usr/bin:/bin")

	found := systemBrowsers(t.Context())
	if len(found.browsers) != 2 || found.defaultID != "firefox" {
		t.Fatalf("found %+v", found)
	}
	if err := openInBrowser(t.Context(), "firefox", gameAddress); err != nil {
		t.Fatal(err)
	}
	if out, err := os.ReadFile(got); err != nil || string(out) != "1|"+gameAddress+"||" {
		t.Errorf("%q %v", out, err)
	}
	wantError(t, openInBrowser(t.Context(), "chromium", gameAddress), "Couldn't start Chromium.")
	wantError(t, openInBrowser(t.Context(), "opera", gameAddress), "Opera isn't installed.")
	if cmd := command("missing-program"); !errors.Is(cmd.Err, exec.ErrNotFound) {
		t.Error(cmd.Err)
	}
}
