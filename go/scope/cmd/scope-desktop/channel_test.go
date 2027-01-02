// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"os"
	"strings"
	"testing"
)

// The linker says nothing about a variable that isn't there.
func TestPackagesNameTheirChannel(t *testing.T) {
	for file, want := range map[string]string{".mise/tasks/build/go-linux": "tarball", ".mise/tasks/build/go-macos": "dmg",
		".mise/tasks/build/go-windows": "exe", "aur/PKGBUILD": "aur"} {
		text, err := os.ReadFile("../../../../" + file)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(text), "-X main.channel="+want) {
			t.Errorf("%s doesn't set main.channel to %s", file, want)
		}
	}
	if channel != "" {
		t.Errorf("a build without a package has the channel %q", channel)
	}
	a := parts(t)
	c, err := a.client(t.Context())
	if err != nil || c.Platform != a.updates.State().Platform || c.Version != version || !c.CheckedAt.IsZero() {
		t.Errorf("%+v %v", c, err)
	}
}
