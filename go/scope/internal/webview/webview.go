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
//   - stays on its own origin. It hands no other address to the system's browser
//     either: the engines take a script for a click, WebView2 for seconds after each
//     script that native code runs. The shell sends the links that the user clicks
//     to its server's open_external_url;
//     A frame may also show the page's previews, at the one origin that its server names;
//   - opens no further windows, and gets no permission: clipboard reading, microphone,
//     location, notifications, screen. Only a window with Options.Camera may use the
//     camera, without the microphone, in the page itself, and once the user agreed;
//   - keeps cookies and storage in memory, or in a folder that ends with it;
//   - has no developer tools.
package webview

import (
	"encoding/json"
	"net/url"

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
	// Camera lets the page ask the user for the camera. Not for windows that approve.
	Camera bool
	// Closed is called on the main thread once the window is gone; nil is fine.
	Closed func()

	// Place is where the window was last; nil leaves it to the system. Its size wins
	// over Width and Height.
	Place               *Geometry
	MinWidth, MinHeight int
	// Hidden: Show brings the window up. Background: it comes up without the keyboard
	// focus, as someone may be typing elsewhere.
	Hidden, Background bool
	// Moved is called on the main thread with each new place; nil is fine.
	Moved func(Geometry)
	// CloseRequested decides on the main thread what the window's close button does:
	// true hides the window. nil closes it.
	CloseRequested func() (hide bool)
	// Focused is called on the main thread when the window gets the keyboard; nil is fine.
	Focused func()
}

// Status is what the window looks like to the user.
type Status struct {
	Visible   bool // not hidden; a minimised window counts
	Minimized bool
	Focused   bool
}

// Geometry is a window's place, in the units and from the corner that the system
// counts in: it means something on the same system only.
type Geometry struct {
	X, Y, Width, Height int
	Maximized           bool
}

func (o Options) size() (w, h int) {
	if o.Place != nil && o.Place.Width > 0 && o.Place.Height > 0 {
		return max(o.Place.Width, o.MinWidth), max(o.Place.Height, o.MinHeight)
	}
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

// navigate decides about a navigation of the window or a frame.
func (o Options) navigate(address string) (allow bool) {
	// What an empty frame starts with. It has the page's rights and no more.
	// The previews' server answers a frame only: a window that asks stays where it is.
	return owns(o.Page.Origin, address) || owns(o.Page.PreviewOrigin, address) || address == "about:blank" || address == "about:srcdoc"
}

// camera: whether the page at address may ask for the camera. A preview has another origin.
func (o Options) camera(address string) bool { return o.Camera && owns(o.Page.Origin, address) }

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
