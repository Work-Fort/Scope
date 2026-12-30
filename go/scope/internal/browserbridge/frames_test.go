// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

// TestFramesInChrome is about what the mock can't prove: which frames Chrome tells
// of, whose origin it enforces, and where a click in a frame lands.
func TestFramesInChrome(t *testing.T) {
	o := Options{Storage: GrantFile{filepath.Join(t.TempDir(), "grants.json")}}
	browsers["chrome"](t, &o)
	m, err := New(t.Context(), o)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.Close)

	html := func(body string) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			fmt.Fprint(w, "<!doctype html><title>Shop</title><body>", body)
		}
	}
	serve := func(pages map[string]string) string {
		mux := http.NewServeMux()
		for path, body := range pages {
			mux.Handle(path, html(body))
		}
		s := httptest.NewServer(mux)
		t.Cleanup(s.Close)
		return s.URL
	}
	other := serve(map[string]string{"/": "other secret <button>Other button</button>"})
	parts := serve(map[string]string{
		"/": `parts text <button onclick="this.textContent = 'Pressed'">Press</button><input type="file" aria-label="Parts file"
			onchange="document.title = 'x'; this.setAttribute('aria-label', 'Has ' + this.files[0].name)">
			<form onsubmit="document.body.append('sent ' + this.q.value); return false"><input name="q" aria-label="Query" value="a"></form>
			<iframe src="` + other + `"></iframe>`,
		"/next": "another document"})
	remote := strings.Replace(other, "127.0.0.1", "localhost", 1) // another site, so another process
	shop := serve(map[string]string{
		"/": `shop text <div style="height: 300px"></div><input type="password" aria-label="PIN" value="1234"><input type="number" aria-label="Count" value="1">
			<iframe id="parts" style="margin: 20px; border: 7px solid; width: 500px; height: 300px" src="` + parts + `"></iframe><a href="` + parts + `/next" target="p">x</a>`,
		"/remote":    `with remote <iframe src="` + remote + `"></iframe>`,
		"/shadow":    `with shadow <div id="d"></div><script>d.attachShadow({mode: 'closed'}).innerHTML = '<iframe src="` + remote + `"></iframe>'</script>`,
		"/sandboxed": `with sandboxed <iframe sandbox src="/inner"></iframe>`,
		"/srcdoc":    `with srcdoc <iframe srcdoc="srcdoc text"></iframe>`,
		"/hidden":    `with hidden <iframe style="display: none" src="` + remote + `"></iframe>`,
		"/covered":   `with covered <iframe src="` + parts + `"></iframe><div style="position: fixed; inset: 0; opacity: 0">cover</div>`,
		"/inner":     "inner text"})

	g, err := m.Grants.Create(t.Context(), NewGrant{Origins: []string{shop, parts}})
	if err != nil {
		t.Fatal(err)
	}
	s, err := m.Attach(t.Context(), g.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	u := &user{client: connect(t, s)}
	text := func() string { return u.do(snapshot(), 0).GetSnapshot().String() }
	hides := func(texts ...string) {
		t.Helper()
		for _, secret := range texts {
			if strings.Contains(text(), secret) {
				t.Errorf("the snapshot has %q", secret)
			}
			w := waitText(secret)
			w.TimeoutMs = 300
			u.do(w, CodeTimeout)
		}
	}

	// An approved frame with one in it that isn't.
	u.sees("parts text")
	hides("other secret")
	if got := text(); strings.Contains(got, "1234") || strings.Contains(got, "•") {
		t.Error("the snapshot has the value of a password field:", got)
	}
	u.do(screenshot(nil), CodeOriginApprovalRequired)
	u.do(typeText(u.ref("Count"), "2"), 0)
	if got := text(); !strings.Contains(got, `value:"12"`) {
		t.Error("the text did not go after what was there:", got)
	}
	u.do(click(u.ref("Press")), 0)
	u.sees("Pressed")
	enter := typeText(u.ref("Query"), "b")
	enter.GetType().Submit = true
	u.do(enter, 0)
	u.sees("sent ab")

	// What counts for a file is the frame that gets it.
	path := filepath.Join(t.TempDir(), "board.zip")
	if err := os.WriteFile(path, []byte("PK"), 0o600); err != nil {
		t.Fatal(err)
	}
	register := func(origin string) string {
		id, err := m.RegisterFile(g.ID, path, origin)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	field := u.ref("Parts file")
	u.do(upload(field, register(shop)), CodeFileOriginMismatch)
	u.do(upload(field, register(parts)), 0)
	u.ref("Has board.zip")

	// The frame loads another document, also at the same address.
	tab := s.tab.(*tab)
	press := u.ref("Pressed")
	for _, next := range []string{parts, parts + "/next"} {
		if err := tab.evaluate(t.Context(), tab.target, `void (document.getElementById("parts").src = `+fmt.Sprintf("%q", next)+`)`, nil); err != nil {
			t.Fatal(err)
		}
		if next == parts {
			for strings.Contains(text(), "Pressed") {
			}
		} else {
			u.sees("another document")
		}
		u.do(click(press), CodeInvalidRequest)
	}
	u.do(screenshot(nil), 0)

	for page, secret := range map[string]string{"/remote": "other secret", "/shadow": "other secret", "/sandboxed": "inner text"} {
		u.goTo(shop+page, 0)
		u.sees("with " + strings.TrimPrefix(page, "/"))
		hides(secret)
		u.do(screenshot(nil), CodeOriginApprovalRequired)
	}
	u.goTo(shop+"/hidden", 0)
	u.do(screenshot(nil), 0)
	u.goTo(shop+"/srcdoc", 0)
	u.sees("srcdoc text") // it has the origin of the page
	jpeg := &browserv1.BrowserScreenshotAction{Format: formatJPEG, MaxWidth: 300, MaxBytes: 5000}
	if k := u.do(screenshot(jpeg), 0).GetScreenshot(); k.GetFormat() != formatJPEG || k.GetWidth() > 300 || len(u.picture) > 5000 {
		t.Errorf("a picture of %d bytes: %v", len(u.picture), k.GetWidth())
	}

	// The page covers its frame, so a click would not reach that.
	u.goTo(shop+"/covered", 0)
	u.sees("parts text")
	u.do(click(u.ref("Press")), CodeInvalidRequest)

	// The end of an approval counts at once.
	field = u.ref("Parts file")
	m.Grants.mu.Lock()
	grant := m.Grants.grants[g.ID]
	grant.Origins = []string{shop}
	m.Grants.grants[g.ID] = grant
	m.Grants.mu.Unlock()
	u.do(upload(field, register(parts)), CodeOriginApprovalRequired)
}
