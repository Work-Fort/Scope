// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package webview

import (
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
)

// TestEmbeddedAndFlowWorkerLiveDesignHMR shows a development server in a frame of a real
// window: its script, its update socket, and nothing of the page or its session. The fort
// has no app domain, as on a single computer.
func TestEmbeddedAndFlowWorkerLiveDesignHMR(t *testing.T) {
	l := keepLog(t)
	f := testfort.New(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	redirect := "http://" + ln.Addr().String() + "/auth/callback"
	ln.Close()
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"), browser(t))
	a.want("sign-in", "window.done = new Promise(yes => addEventListener('workfort:signed-in', e => yes(e.detail.error ?? 'signed in'), {once: true}));"+
		"const login = await (await call('start_fort_login', {fort: 'home', fortUrl: "+quote(f.URL)+", redirectUri: "+quote(redirect)+"})).json();"+
		"await call('open_external_url', {url: login.auth_url}); return soon(window.done, 15000)", "signed in")

	a.want("listening", `window.told = []; window.failed = [];
		addEventListener('message', e => { if (e.data.preview) told.push(e.origin + ' ' + e.data.preview); else failed.push(e.data.code) });
		window.until = async (what) => { for (let i = 0; i < 100; i++) { if (told.some(x => x.endsWith(what))) return 'yes'; await new Promise(r => setTimeout(r, 50)) } return JSON.stringify([told, failed, violations]) };
		window.show = async () => {
			const r = await fetch('/forts/home/api/previews', {method: 'POST', body: '{"preview_ref":"ref-1"}', headers: {'Content-Type': 'application/json', 'X-Workfort-Loopback': host.token}});
			if (r.status !== 201) return r.status + await r.text();
			window.preview = await r.json();
			window.frame_ = document.body.appendChild(document.createElement('iframe'));
			frame_.src = preview.launch_url;
			return 'shown';
		}; return 'yes'`, "yes")
	a.want("a preview", "return show()", "shown")
	// No cookie or title of ours, and its own server where our commands would be.
	a.want("the preview runs apart", "return until('loaded none refused app _host/invoke')", "yes")
	a.want("its update socket", "return until('connected vite-hmr')", "yes")
	if n := f.Previews.Push("second"); n != 1 {
		t.Errorf("%d sockets", n)
	}
	a.want("an update", "return until('update second')", "yes")
	if runtime.GOOS == "windows" {
		// Chromium looks for a camera before it looks at the policy, so without one, as in CI,
		// any page gets NotFoundError. What the policy says doesn't depend on the computer.
		a.want("no camera for it", "return until('camera policy false')", "yes")
		a.want("no camera when it asks", "return Promise.race(['NotAllowedError', 'NotFoundError'].map(e => until('camera refused ' + e)))", "yes")
	} else {
		a.want("no camera for it", "return until('camera refused NotAllowedError')", "yes")
	}
	a.want("its origin", "return told.every(x => x.startsWith(preview.origin + ' ')) && preview.origin !== location.origin", "true")
	a.want("the window stays, and so does its session", "return location.pathname + (await call('test_poke')).status", "/200")
	if a.pokes.Load() != 1 {
		t.Errorf("%d calls of the page's command", a.pokes.Load())
	}
	if leaks := f.Previews.Leaks(); len(leaks) > 0 {
		t.Errorf("Pylon's relay got %q", leaks)
	}
	// Another program of this computer, at the preview's host. Its port is a usual one: WebKit
	// before 2.54 drops a frame at a restricted port, such as 1, without a word of the policy.
	var reached atomic.Int32
	neighbour := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { reached.Add(1) }))
	defer neighbour.Close()
	_, port, _ := net.SplitHostPort(neighbour.Listener.Addr().String())
	a.want("no other frame", "const n = violations.length; for (const u of ['https://example.com/', preview.origin.replace(/\\d+$/, "+quote(port)+"), preview.origin.replace('://', '://x')]) document.body.appendChild(document.createElement('iframe')).src = u;"+
		"await new Promise(r => setTimeout(r, 500)); return violations.slice(n).filter(v => v.startsWith('frame-src')).length", "3")
	if n := reached.Load(); n != 0 {
		t.Errorf("a frame reached another port: %d requests", n)
	}

	f.Previews.Lose()
	a.want("the end of the access", "return until('closed')", "yes")
	a.want("another preview", "told.length = 0; frame_.remove(); return show()", "shown")
	a.want("another preview runs", "return until('connected vite-hmr')", "yes")
	a.want("ended", "return (await fetch('/forts/home/api/previews/' + preview.preview_id, {method: 'DELETE', headers: {'X-Workfort-Loopback': host.token}})).status", "204")
	a.want("ended at once", "return until('closed')", "yes")
	if s := l.String(); strings.Contains(s, "ticket=") {
		t.Error("a launch address is in the log")
	}
}
