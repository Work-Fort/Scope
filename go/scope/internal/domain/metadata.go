// SPDX-License-Identifier: Apache-2.0

package domain

import (
	"regexp"
	"slices"
)

// maxEntityPrefixes of workfort.common.v1.ServiceManifest.entity_prefixes.
const maxEntityPrefixes = 32

var (
	entityPrefix = regexp.MustCompile(`^[a-z][a-z0-9]{0,30}_$`)
	iconKey      = regexp.MustCompile(`^[a-z][a-z0-9-]{0,31}$`)
)

// SanitizeEntityPrefixes keeps the first valid, distinct prefixes in order.
func SanitizeEntityPrefixes(prefixes []string) []string {
	var out []string
	for _, p := range prefixes {
		if len(out) == maxEntityPrefixes {
			break
		}
		if entityPrefix.MatchString(p) && !slices.Contains(out, p) {
			out = append(out, p)
		}
	}
	return out
}

// SanitizeIcon returns "" for anything but a symbolic key, such as markup or a URL.
func SanitizeIcon(icon string) string {
	if !iconKey.MatchString(icon) {
		return ""
	}
	return icon
}
