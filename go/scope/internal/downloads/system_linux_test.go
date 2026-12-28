// SPDX-License-Identifier: Apache-2.0

package downloads

import "testing"

func TestUserDownloadDir(t *testing.T) {
	for text, want := range map[string]string{
		"# comment\nXDG_DESKTOP_DIR=\"$HOME/Desktop\"\nXDG_DOWNLOAD_DIR=\"$HOME/Töp/dl\"\n": "/home/u/Töp/dl",
		`XDG_DOWNLOAD_DIR="/data/a\"b"`:  `/data/a"b`,
		`XDG_DOWNLOAD_DIR="$HOME/"`:      "/home/u",
		`XDG_DOWNLOAD_DIR="relative"`:    "",
		`XDG_DOWNLOAD_DIR="$HOMEWARD/x"`: "",
		`#XDG_DOWNLOAD_DIR="/x"`:         "",
		`XDG_DOWNLOAD_DIR=/x`:            "",
		"":                               "",
	} {
		if got := userDownloadDir(text, "/home/u"); got != want {
			t.Errorf("%q: %q", text, got)
		}
	}
}

func TestLauncherProperties(t *testing.T) {
	p := launcherProperties(Taskbar{Visible: true, Percent: 25})
	if p["progress"].Value() != 0.25 || p["progress-visible"].Value() != true {
		t.Error(p)
	}
	if p := launcherProperties(Taskbar{}); p["progress-visible"].Value() != false {
		t.Error(p)
	}
}
