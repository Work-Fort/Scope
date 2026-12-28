// SPDX-License-Identifier: Apache-2.0

package webview

import (
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
)

const origin = "http://wf-0123.localhost:40001"

func TestNavigation(t *testing.T) {
	for address, want := range map[string]struct{ allow, leaves bool }{
		origin:                                 {allow: true},
		origin + "/forts/a/chat?x=1#y":         {allow: true},
		"about:blank":                          {allow: true},
		"about:srcdoc":                         {allow: true},
		"https://example.com/a":                {leaves: true},
		"http://example.com/":                  {leaves: true},
		"http://wf-0123.localhost:400011/":     {},
		"http://wf-0123.localhost:40002/":      {},
		"http://wf-9999.localhost:40001/":      {},
		origin + ".evil.example/":              {},
		"http://user@wf-0123.localhost:40001/": {},
		"http://WF-9999.LOCALHOST.:40001/":     {},
		"https://wf-0123.localhost:40001/":     {},
		"http://127.0.0.1:40001/":              {leaves: true},
		"http://localhost.:40001/":             {leaves: true},
		"http://[::1]:40001/":                  {leaves: true},
		"https://a:b@example.com/":             {},
		"file:///etc/passwd":                   {},
		"data:text/html,x":                     {},
		"blob:" + origin + "/1":                {},
		"javascript:alert(1)":                  {},
		"workfort://auth/callback?code=x":      {},
		"wails://localhost/":                   {},
		"":                                     {},
	} {
		for _, clicked := range []bool{false, true} {
			out := make(chan string, 1)
			o := Options{Page: loopback.Bootstrap{Origin: origin}, External: func(u string) { out <- u }}
			if got := o.navigate(address, clicked); got != want.allow {
				t.Errorf("%q: allowed %v", address, got)
			}
			if want.leaves && clicked {
				select {
				case got := <-out:
					if got != address {
						t.Errorf("%q opened %q", address, got)
					}
				case <-time.After(5 * time.Second):
					t.Errorf("%q was not opened", address)
				}
				continue
			}
			select {
			case got := <-out:
				t.Errorf("%q (clicked %v) opened %q", address, clicked, got)
			case <-time.After(5 * time.Millisecond):
			}
		}
	}
}

// Text from outside can't end the script it is put in.
func TestScriptsQuote(t *testing.T) {
	o := Options{Page: loopback.Bootstrap{Origin: origin, Token: "tok"}, HourCycle: "h23"}
	s := o.eventScript("workfort:signed-in", map[string]string{"error": "</script>\u2028\"});alert(1)//"})
	if strings.Contains(s, "</script>") || strings.Contains(s, "\u2028") || strings.Contains(s, `:""});alert`) {
		t.Error(s)
	}
	if s := o.startScript(); !strings.Contains(s, `"hourCycle":"h23"`) || !strings.HasPrefix(s, "(()=>{if(window!==window.top||location.origin!==\""+origin+"\")return;") {
		t.Error(s)
	}
}
