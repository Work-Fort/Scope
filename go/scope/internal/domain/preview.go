// SPDX-License-Identifier: Apache-2.0

package domain

import (
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Preview is a running Live Design preview of one viewer, as Pylon answers for it. Its
// JSON is that of Pylon's CreatePreviewResponse.
type Preview struct {
	ID string `json:"preview_id"`
	// Origin is the preview's own, and LaunchURL opens it in a frame, once. LaunchURL is a
	// secret: never log it.
	Origin    string    `json:"origin"`
	LaunchURL string    `json:"launch_url"`
	Expires   time.Time `json:"expires_at"`
}

// PreviewSource returns pattern if it is a CSP source for the previews of one fort, and
// otherwise "". Pylon declares it, as "https://*.apps.example.com", or for a fort on this
// computer "http://*.localhost:17300". It goes into the page's frame-src, so nothing
// wider passes: no scheme alone, no "*", no top-level domain, and no second source.
func PreviewSource(pattern string) string {
	scheme, rest, ok := strings.Cut(pattern, "://*.")
	if !ok || scheme != "http" && scheme != "https" || len(rest) > 253 {
		return ""
	}
	host, port, hasPort := strings.Cut(rest, ":")
	if n, err := strconv.Atoi(port); hasPort && (err != nil || n < 1 || n > 65535 || strconv.Itoa(n) != port) {
		return ""
	}
	labels := strings.Split(host, ".")
	if len(labels) < 2 && host != "localhost" {
		return ""
	}
	for _, l := range labels {
		if l == "" || len(l) > 63 || l[0] == '-' || l[len(l)-1] == '-' || strings.Trim(l, "abcdefghijklmnopqrstuvwxyz0123456789-") != "" {
			return ""
		}
	}
	if _, err := netip.ParseAddr(host); err == nil {
		return ""
	}
	if u, err := url.Parse(scheme + "://" + rest); err != nil || u.Host != rest {
		return ""
	}
	return pattern
}
