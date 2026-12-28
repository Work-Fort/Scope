// SPDX-License-Identifier: Apache-2.0

package domain

import (
	"strings"
	"unicode"
)

// Limits of workfort.common.v1.ServiceManifest.notification_sounds.
const (
	maxSounds    = 8
	maxSoundKey  = 32
	maxSoundPath = 256
)

func validSoundKey(k string) bool {
	if k == "" || len(k) > maxSoundKey {
		return false
	}
	return !strings.ContainsFunc(k, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' || r == '-')
	})
}

// validSoundPath: a service-relative /ui/... path without tricks.
func validSoundPath(p string) bool {
	if len(p) > maxSoundPath || !strings.HasPrefix(p, "/ui/") || strings.HasSuffix(p, "/") {
		return false
	}
	if strings.ContainsFunc(p, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsControl(r) || strings.ContainsRune(`\?#%`, r)
	}) {
		return false
	}
	for _, seg := range strings.Split(p[1:], "/") {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

// SanitizeSounds keeps the valid entries, and none when there are too many.
func SanitizeSounds(sounds map[string]string) map[string]string {
	if len(sounds) > maxSounds {
		return nil
	}
	out := map[string]string{}
	for k, v := range sounds {
		if validSoundKey(k) && validSoundPath(v) {
			out[k] = v
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// SanitizeSoundKey returns nil for a missing or malformed key.
func SanitizeSoundKey(s *string) *string {
	if s == nil {
		return nil
	}
	k := strings.TrimSpace(*s)
	if !validSoundKey(k) {
		return nil
	}
	return &k
}
