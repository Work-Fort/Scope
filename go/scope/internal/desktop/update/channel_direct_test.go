// SPDX-License-Identifier: Apache-2.0

//go:build direct_download && !appstore

package update

import "testing"

func TestADirectBuildOffersItsInstaller(t *testing.T) {
	all := append(scope("v0.45.0").Assets, asset{Name: "workfort-desktop-linux-arm64.tar.xz"}, asset{Name: "workfort-desktop-linux-amd64.tar.xz"})
	few := []asset{{Name: "workfort-desktop-windows-x64.msi"}, {Name: "WorkFort.dmg"}, {Name: "workfort-desktop-linux-arm64.tar.xz"}}
	for _, c := range []struct {
		assets         []asset
		os, arch, want string
	}{
		{all, "darwin", "arm64", "workfort-desktop-macos-arm64.dmg"}, {all, "darwin", "amd64", "workfort-desktop-macos-x64.dmg"},
		{all, "windows", "amd64", "workfort-desktop-windows-x64-setup.exe"}, {all, "freebsd", "amd64", ""},
		{all, "linux", "amd64", "workfort-desktop-linux-amd64.tar.xz"}, {all, "linux", "arm64", "workfort-desktop-linux-arm64.tar.xz"},
		{few, "windows", "arm64", few[0].Name}, {few, "darwin", "arm64", few[1].Name}, {few, "linux", "amd64", ""},
	} {
		got := ""
		if a := selectAsset(c.assets, c.os, c.arch); a != nil {
			got = a.Name
		}
		if got != c.want {
			t.Errorf("%s %s: %q, want %q", c.os, c.arch, got, c.want)
		}
	}
	l := latestOf(scope("v0.45.0"), "darwin", "arm64")
	if !SelfUpdate || *l.AssetName != "workfort-desktop-macos-arm64.dmg" || l.DownloadURL != "https://example.invalid/"+*l.AssetName {
		t.Errorf("%+v", l)
	}
}
