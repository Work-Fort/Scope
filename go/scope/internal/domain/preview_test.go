// SPDX-License-Identifier: Apache-2.0

package domain

import "testing"

func TestPreviewSource(t *testing.T) {
	for _, ok := range []string{"https://*.apps.example.com", "https://*.apps.example.com:8443", "http://*.localhost:17300", "http://*.apps.fort.lan"} {
		if got := PreviewSource(ok); got != ok {
			t.Errorf("%q: %q", ok, got)
		}
	}
	for _, bad := range []string{"", "*", "https:", "http:", "https://*", "https://*.", "https://*.com", "https://*.*.com", "https://*.a.com/", "https://*.a.com *",
		"https://*.a.com; script-src *", "https://*.a.com,b", "https://*.a.com\n", "ws://*.a.com", "data:", "'self'", "https://a.com", "https://*.a.com:*",
		"https://*.a.com:0", "https://*.a.com:", "https://*.a..com", "https://*.A.com", "https://*.x@a.com", "https://*.10.0.0.1", "https://*.a.com?x", "https://*.-a.com"} {
		if got := PreviewSource(bad); got != "" {
			t.Errorf("%q passes as %q", bad, got)
		}
	}
}
