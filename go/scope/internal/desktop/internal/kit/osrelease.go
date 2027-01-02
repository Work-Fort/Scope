// SPDX-License-Identifier: Apache-2.0

package kit

import "strings"

// OSReleaseFile says which Linux distribution this is.
const OSReleaseFile = "/etc/os-release"

// ParseOSRelease reads the assignments of os-release(5), whose values are quoted as
// in a shell.
func ParseOSRelease(data string) map[string]string {
	values := map[string]string{}
	for line := range strings.Lines(data) {
		key, value, ok := strings.Cut(strings.TrimSpace(line), "=")
		if !ok || strings.HasPrefix(key, "#") {
			continue
		}
		if n := len(value); n >= 2 && (value[0] == '"' || value[0] == '\'') && value[n-1] == value[0] {
			quote := value[0]
			value = value[1 : n-1]
			if quote == '"' {
				value = strings.NewReplacer(`\\`, `\`, `\"`, `"`, `\$`, `$`, "\\`", "`").Replace(value)
			}
		}
		values[key] = strings.TrimSpace(value)
	}
	return values
}
