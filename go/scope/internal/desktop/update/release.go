// SPDX-License-Identifier: Apache-2.0

package update

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

// ReleasesURL is the latest stable release of Scope.
const ReleasesURL = "https://api.github.com/repos/Work-Fort/Scope/releases/latest"

const (
	requestTimeout = 15 * time.Second
	// maxRelease bounds GitHub's answer, notes and assets included.
	maxRelease = 4 << 20
)

// release is what the checker reads of a GitHub release.
type release struct {
	Tag        *string `json:"tag_name"`
	Page       string  `json:"html_url"`
	Draft      bool    `json:"draft"`
	Prerelease bool    `json:"prerelease"`
	Assets     []asset `json:"assets"`
}

type asset struct {
	Name string `json:"name"`
	URL  string `json:"browser_download_url"`
}

// Latest is the newest stable release as the shell shows it.
type Latest struct {
	Version    string `json:"version"` // with a "v"
	ReleaseURL string `json:"release_url"`
	// DownloadURL is this platform's installer, or the release page without one.
	DownloadURL string  `json:"download_url"`
	AssetName   *string `json:"asset_name"`
}

// Why a check found nothing. Never shown as an error.
const (
	offline     = "offline"      // no connection to GitHub
	rateLimited = "rate_limited" // GitHub's limit for anonymous requests
	unavailable = "unavailable"  // any other answer
)

// latestOf is nil for drafts, prereleases and tags that aren't versions.
func latestOf(r release, goos, arch string) *Latest {
	if r.Draft || r.Prerelease || r.Tag == nil {
		return nil
	}
	v, ok := parseVersion(*r.Tag)
	if !ok || v.pre != "" {
		return nil
	}
	l := &Latest{Version: display(*r.Tag), ReleaseURL: r.Page, DownloadURL: r.Page}
	if a := selectAsset(r.Assets, goos, arch); a != nil {
		l.DownloadURL, l.AssetName = a.URL, &a.Name
	}
	return l
}

// selectAsset finds the installer by the names that the release workflow gives:
// workfort-desktop-macos-arm64.dmg, workfort-desktop-windows-x64-setup.exe, ….
// Linux installs through its package manager; only an AppImage would match.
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
		return first(".appimage")
	}
	return nil
}

func classify(status int, remaining string) string {
	if status == http.StatusTooManyRequests || status == http.StatusForbidden && strings.TrimSpace(remaining) == "0" {
		return rateLimited
	}
	return unavailable
}

// fetch asks for the latest release; why is "" when that worked.
func fetch(ctx context.Context, client *http.Client, url, agent, goos, arch string) (l *Latest, why string) {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, unavailable
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	req.Header.Set("User-Agent", agent)
	resp, err := client.Do(req)
	if err != nil {
		slog.Debug("update check", "error", err)
		return nil, offline
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		slog.Debug("update check: refused", "status", resp.StatusCode)
		return nil, classify(resp.StatusCode, resp.Header.Get("X-RateLimit-Remaining"))
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxRelease+1))
	var r release
	if err != nil || len(data) > maxRelease || json.Unmarshal(data, &r) != nil || r.Tag == nil {
		slog.Debug("update check: unreadable release")
		return nil, unavailable
	}
	return latestOf(r, goos, arch), ""
}
