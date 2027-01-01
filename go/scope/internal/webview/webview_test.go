// SPDX-License-Identifier: Apache-2.0

package webview

import (
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
)

const origin = "http://wf-0123.localhost:40001"

func TestNavigation(t *testing.T) {
	o := Options{Page: loopback.Bootstrap{Origin: origin}}
	for address, want := range map[string]bool{
		origin:                                 true,
		origin + "/forts/a/chat?x=1#y":         true,
		"about:blank":                          true,
		"about:srcdoc":                         true,
		"https://example.com/a":                false,
		"http://example.com/":                  false,
		"http://wf-0123.localhost:400011/":     false,
		"http://wf-0123.localhost:40002/":      false,
		"http://wf-9999.localhost:40001/":      false,
		origin + ".evil.example/":              false,
		"http://user@wf-0123.localhost:40001/": false,
		"https://wf-0123.localhost:40001/":     false,
		"http://127.0.0.1:40001/":              false,
		"http://[::1]:40001/":                  false,
		"file:///etc/passwd":                   false,
		"data:text/html,x":                     false,
		"blob:" + origin + "/1":                false,
		"javascript:alert(1)":                  false,
		"workfort://auth/callback?code=x":      false,
		"wails://localhost/":                   false,
		"":                                     false,
	} {
		if got := o.navigate(address); got != want {
			t.Errorf("%q: allowed %v", address, got)
		}
	}
	const preview = "http://pv-4567.localhost:40002"
	if o.navigate(preview + "/") {
		t.Error("a preview's address without a preview server")
	}
	o.Page.PreviewOrigin = preview
	for address, want := range map[string]bool{preview + "/a": true, origin + "/": true, "http://pv-4567.localhost:40003/": false,
		"http://pv-9999.localhost:40002/": false, "https://example.com/": false} {
		if got := o.navigate(address); got != want {
			t.Errorf("with previews, %q: allowed %v", address, got)
		}
	}
}

func TestCameraIsForThePageItself(t *testing.T) {
	const preview = "http://pv-4567.localhost:40002"
	o := Options{Page: loopback.Bootstrap{Origin: origin, PreviewOrigin: preview}}
	if o.camera(origin + "/") {
		t.Error("a window that wasn't given it")
	}
	o.Camera = true
	for address, want := range map[string]bool{
		origin: true, origin + "/": true, origin + "/forts/a/chat?x=1": true,
		preview: false, preview + "/": false, "about:blank": false, "about:srcdoc": false, "": false, "null": false,
		"https://example.com/": false, "http://wf-0123.localhost:40002/": false, "http://wf-0123.localhost:400011/": false,
		"https://wf-0123.localhost:40001/": false, "http://127.0.0.1:40001/": false, "http://user@wf-0123.localhost:40001/": false,
		"blob:" + origin + "/1": false,
	} {
		if got := o.camera(address); got != want {
			t.Errorf("%q: allowed %v", address, got)
		}
	}
	o.Page = loopback.Bootstrap{}
	if o.camera("") || o.camera("http://") {
		t.Error("a window without a page")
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
