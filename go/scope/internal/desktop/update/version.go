// SPDX-License-Identifier: Apache-2.0

package update

import (
	"regexp"
	"strconv"
	"strings"
)

// version is a semantic version; build metadata doesn't count.
type version struct {
	numbers [3]uint64
	pre     string
}

var (
	semver = regexp.MustCompile(`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)` +
		`(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?` +
		`(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$`)
	// described is what git describe adds for commits past a tag. As a prerelease
	// it would be older than the tag.
	described = regexp.MustCompile(`^\d+-g[0-9a-fA-F]+$`)
)

func trimV(s string) string {
	if s != "" && (s[0] == 'v' || s[0] == 'V') {
		return s[1:]
	}
	return s
}

// parseVersion reads "v1.2.3", "1.2.3-rc.1" and what git describe gives
// ("v1.2.3-4-gabc1234-dirty", which is 1.2.3).
func parseVersion(raw string) (v version, ok bool) {
	m := semver.FindStringSubmatch(strings.TrimSuffix(trimV(strings.TrimSpace(raw)), "-dirty"))
	if m == nil {
		return v, false
	}
	for i := range v.numbers {
		n, err := strconv.ParseUint(m[i+1], 10, 64)
		if err != nil {
			return version{}, false
		}
		v.numbers[i] = n
	}
	if !described.MatchString(m[4]) {
		v.pre = m[4]
	}
	return v, true
}

// after: the stable version v is newer than w.
func (v version) after(w version) bool {
	for i, n := range v.numbers {
		if n != w.numbers[i] {
			return n > w.numbers[i]
		}
	}
	return w.pre != "" // a prerelease comes before its release
}

// isNewer: latest is a stable version newer than current. Unknown versions never
// see an update.
func isNewer(latest, current string) bool {
	l, ok := parseVersion(latest)
	c, ok2 := parseVersion(current)
	return ok && ok2 && l.pre == "" && l.after(c)
}

// placeholder is the version of a local build that nobody stamped.
const placeholder = "0.1.0"

func isDev(current string) bool {
	_, ok := parseVersion(current)
	return !ok || strings.TrimSpace(current) == placeholder
}

// display is a version or tag with a "v".
func display(raw string) string {
	s := strings.TrimSpace(raw)
	if rest := trimV(s); rest != s {
		return "v" + rest
	}
	if _, ok := parseVersion(s); ok {
		return "v" + s
	}
	return s
}
