// SPDX-License-Identifier: Apache-2.0

//go:build direct_download && !appstore

package update

import "strings"

// SelfUpdate: this program was downloaded by its user, who also gets the next one that
// way. Only the builds for the Windows installer, the macOS DMG and the Linux archive have
// the tag direct_download (#workfort-product#498).
const SelfUpdate = true

// offer points the user to this platform's installer.
func offer(l *Latest, assets []asset, goos, arch string) {
	if a := selectAsset(assets, goos, arch); a != nil {
		l.DownloadURL, l.AssetName = a.URL, &a.Name
	}
}

// selectAsset finds the installer by the names that the release workflow gives:
// workfort-desktop-macos-arm64.dmg, workfort-desktop-windows-x64-setup.exe, ….
// On Linux it is workfort-desktop-linux-amd64.tar.xz, for that processor only.
func selectAsset(assets []asset, goos, arch string) *asset {
	var tokens []string
	switch arch {
	case "arm64":
		tokens = []string{"arm64", "aarch64"}
	case "amd64":
		tokens = []string{"x64", "x86_64", "amd64"}
	}
	tokens = append(tokens, "universal")
	first := func(suffix string) *asset {
		var other *asset
		for i := range assets {
			name := strings.ToLower(assets[i].Name)
			if !strings.HasSuffix(name, suffix) {
				continue
			}
			for _, t := range tokens {
				if strings.Contains(name, t) {
					return &assets[i]
				}
			}
			if other == nil {
				other = &assets[i]
			}
		}
		return other
	}
	switch goos {
	case "darwin":
		return first(".dmg")
	case "windows":
		if a := first("-setup.exe"); a != nil {
			return a
		}
		return first(".msi")
	case "linux":
		for i := range assets {
			if strings.EqualFold(assets[i].Name, "workfort-desktop-linux-"+arch+".tar.xz") {
				return &assets[i]
			}
		}
	}
	return nil
}
