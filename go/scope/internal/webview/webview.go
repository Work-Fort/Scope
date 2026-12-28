// SPDX-License-Identifier: Apache-2.0

// Package webview shows a page of internal/loopback in a window of the system's
// own WebView: WebKitGTK, WKWebView or WebView2. The window code needs the build
// tag "desktop".
//
// It gives the page nothing. No window has a script message handler, a custom
// scheme or a host object, so a page can reach native code only through its
// loopback server, which knows which window it serves: every window has a server,
// secrets, cookies and a list of commands of its own. A new feature must go there,
// never into a bridge here.
//
// Every window
//   - stays on its own origin; other addresses go to Options.External when the user
//     clicked them, and nowhere otherwise;
//   - opens no further windows, and gets no permission: clipboard reading, camera,
//     microphone, location, notifications;
//   - keeps cookies and storage in memory, or in a folder that ends with it;
//   - has no developer tools.
package webview

import (
	"encoding/json"
	"net/url"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
)

// Options of a window. Page is required.
type Options struct {
	Title         string
	Width, Height int
	// Page is the server's, new for this window.
	Page loopback.Bootstrap
	// HourCycle is the system's clock format, "h12", "h23" or "" if unknown.
	HourCycle string
	// External opens an http(s) address that the user clicked. nil: nothing does.
	// It is called on a goroutine of its own.
	External func(url string)
	// Closed is called on the main thread once the window is gone; nil is fine.
	Closed func()
}

func (o Options) size() (w, h int) {
	if o.Width <= 0 || o.Height <= 0 {
		return 1200, 800
	}
	return o.Width, o.Height
}

// owns: only address is a page of origin. Compared after parsing, so that neither
// a longer port, a user name nor a look-alike host passes.
func owns(origin, address string) bool {
	o, err := url.Parse(origin)
	if err != nil || o.Host == "" {
		return false
	}
	u, err := url.Parse(address)
	return err == nil && u.Scheme == o.Scheme && u.Host == o.Host && u.User == nil && u.Opaque == ""
}

// navigate decides about a navigation of the window or a frame. Only the user's
// own click leads out, to the system's browser.
func (o Options) navigate(address string, clicked bool) (allow bool) {
	// What an empty frame starts with. It has the page's rights and no more.
	if owns(o.Page.Origin, address) || address == "about:blank" || address == "about:srcdoc" {
		return true
	}
	if clicked && o.External != nil && leaves(address) {
		go o.External(address)
	}
	return false
}

// leaves: a click may open address in the system's browser. Names under .localhost
// are ours, such as another window's.
func leaves(address string) bool {
	u, err := url.Parse(address)
	if err != nil || u.Scheme != "http" && u.Scheme != "https" || u.Host == "" || u.User != nil {
		return false
	}
	return !strings.HasSuffix(strings.ToLower(strings.TrimSuffix(u.Hostname(), ".")), ".localhost")
}

func quote(v any) string {
	b, _ := json.Marshal(v) // escapes <, > and the line separators too
	return string(b)
}

// guarded runs code only in the page itself: not in a frame, nor on another origin,
// where the engine runs start scripts too.
func (o Options) guarded(code string) string {
	return "(()=>{if(window!==window.top||location.origin!==" + quote(o.Page.Origin) + ")return;" + code + "})();"
}

// startScript gives the page what docs/frontend/host-bridge.md says.
func (o Options) startScript() string {
	host := map[string]any{"version": 1, "transport": "loopback", "platform": "desktop",
		"token": o.Page.Token, "capabilities": o.Page.Capabilities}
	if o.HourCycle != "" {
		host["hourCycle"] = o.HourCycle
	}
	return o.guarded("window.__WORKFORT_HOST__=" + quote(host) + ";")
}

func (o Options) eventScript(name string, detail any) string {
	return o.guarded("window.dispatchEvent(new CustomEvent(" + quote(name) + ",{detail:" + quote(detail) + "}));")
}
