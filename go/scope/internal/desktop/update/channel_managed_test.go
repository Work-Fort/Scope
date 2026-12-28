// SPDX-License-Identifier: Apache-2.0

//go:build !direct_download || appstore

package update

import "testing"

// TestAManagedBuildOffersNoInstaller: pacman's, the container's and the stores' builds
// name the release and its page, and nothing to install.
func TestAManagedBuildOffersNoInstaller(t *testing.T) {
	if SelfUpdate {
		t.Error("a build must ask for direct_download")
	}
	for _, goos := range []string{"linux", "darwin", "windows"} {
		if l := latestOf(scope("v0.45.0"), goos, "amd64"); l == nil || l.DownloadURL != l.ReleaseURL || l.AssetName != nil {
			t.Errorf("%s: %+v", goos, l)
		}
	}
}
