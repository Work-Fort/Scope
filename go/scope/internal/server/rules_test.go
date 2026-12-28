// SPDX-License-Identifier: Apache-2.0

package server

import (
	"strings"
	"testing"
)

func TestRules(t *testing.T) {
	for in, want := range map[string]bool{
		"/media/a/b.png?exp=1&sig=x": true, "/media/a?sig=x&exp=1": true,
		"/media/a?exp=1": false, "/media/a?exp=&sig=": false, "/media/?exp=1&sig=x": false, "/media/../a?exp=1&sig=x": false,
		"/media/%2e%2e/a?exp=1&sig=x": false, "/api/a?exp=1&sig=x": false,
	} {
		path, query, _ := strings.Cut(in, "?")
		if isSignedMedia(path, query) != want {
			t.Errorf("signed media %s: want %v", in, want)
		}
	}
	for in, want := range map[string]bool{"a/b": false, "a/../b": true, "a/%2E./b": true, "a/%2e": true, "a/..b": false, "": false} {
		if hasDotSegment(in) != want {
			t.Errorf("dot segment %q: want %v", in, want)
		}
	}
	for in, want := range map[string]bool{"svc_1-a": true, "": false, "-a": false, "a.b": false, "a%2fb": false, strings.Repeat("a", 129): false} {
		if isServiceRef(in) != want {
			t.Errorf("service ref %q: want %v", in, want)
		}
	}
}
