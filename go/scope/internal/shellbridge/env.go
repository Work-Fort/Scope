// SPDX-License-Identifier: Apache-2.0

package shellbridge

// withEnv is env and more, whose variables count.
func withEnv(env []string, more map[string]string) []string {
	out := env[:len(env):len(env)]
	for name, value := range more {
		out = append(out, name+"="+value) // the last one of a name counts
	}
	return out
}
