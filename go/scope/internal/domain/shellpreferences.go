// SPDX-License-Identifier: Apache-2.0

package domain

import "errors"

// Limits of one shell preference, in bytes. The shell keeps its values under a
// third of the second.
const (
	maxPreferenceKey   = 512
	maxPreferenceValue = 256 << 10
)

// ErrPreferenceSize refuses a shell preference.
var ErrPreferenceSize = errors.New("this setting is too large")

// CheckShellPreferences refuses changes that no store should take.
func CheckShellPreferences(changes map[string]*string) error {
	for k, v := range changes {
		if k == "" || len(k) > maxPreferenceKey || v != nil && len(*v) > maxPreferenceValue {
			return ErrPreferenceSize
		}
	}
	return nil
}
