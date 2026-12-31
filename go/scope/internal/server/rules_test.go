// SPDX-License-Identifier: Apache-2.0

package server

import (
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

func TestRules(t *testing.T) {
	for in, want := range map[string]bool{
		"/media/a/b.png?exp=1&sig=x": true, "/media/a?sig=x&exp=1": true,
		"/media/a?exp=1": false, "/media/a?exp=&sig=": false, "/media/?exp=1&sig=x": false, "/media/../a?exp=1&sig=x": false,
		"/media/%2e%2e/a?exp=1&sig=x": false, "/api/a?exp=1&sig=x": false,
	} {
		path, query, _ := strings.Cut(in, "?")
		if domain.IsSignedMedia(path, query) != want {
			t.Errorf("signed media %s: want %v", in, want)
		}
	}
	for in, want := range map[string]bool{
		"/forts/a/api/files/media/b.html?exp=1&sig=x": true, "/forts/a/api/files/media/b.html?exp=1": false,
		"/forts/a/api/files/v1/b?exp=1&sig=x": false, "/forts/a/api/files/media/%2e%2e/b?exp=1&sig=x": false,
		"/forts/a/api/shared-ui/media/b?exp=1&sig=x": false, "/forts/a/api/admin/services/media/b?exp=1&sig=x": false,
		"/forts//api/files/media/b?exp=1&sig=x": false, "/forts/a/api//media/b?exp=1&sig=x": false,
		"/forts/a/ws/files/media/b?exp=1&sig=x": false, "/media/b?exp=1&sig=x": false, "/?exp=1&sig=x": false,
	} {
		path, query, _ := strings.Cut(in, "?")
		if domain.IsSignedMediaRoute(path, query) != want {
			t.Errorf("signed media route %s: want %v", in, want)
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
