// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package webview

import (
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
	"github.com/Work-Fort/Scope/go/scope/internal/webview/webviewtest"
)

// onMain runs f on the main thread and waits for it.
func onMain(t *testing.T, f func()) {
	t.Helper()
	done := make(chan struct{})
	Do(func() { f(); close(done) })
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("no answer")
	}
}

// The handler of a real window denies whatever the machine has: the request is the
// test's own, not one that needs a location service to come up.
func TestPermissionsAreDenied(t *testing.T) {
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"), nil)
	var allowed, denied int
	onMain(t, func() { allowed, denied = webviewtest.AskPermission(a.window.handle()) })
	if allowed != 0 || denied == 0 {
		t.Errorf("allowed %d, denied %d", allowed, denied)
	}
}

const (
	look = `const look = async (o) => { const s = await navigator.mediaDevices.getUserMedia(o); const kinds = s.getTracks().map(t => t.kind).join(); s.getTracks().forEach(t => t.stop()); return kinds };
		const name = (p) => p.then(x => x, e => e.name); `
	video = look + "return name(soon(look({video: true})))"
)

// withCameras gives the page WebKit's own pretended cameras and microphones, and forgets
// what the user of an earlier test said.
func withCameras(t *testing.T, a *app) {
	onMain(t, func() { cameraAnswer = cameraUnasked; webviewtest.PretendDevices(a.window.handle()) })
	t.Cleanup(func() { onMain(t, func() { cameraAnswer = cameraUnasked }) })
}

// answer waits for the question and answers it. It returns what the question says.
func answer(t *testing.T, how webviewtest.Choice) (text string) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		if onMain(t, func() { text = webviewtest.AnswerQuestion(how) }); text != "" {
			return text
		}
	}
	t.Fatal("no question")
	return ""
}

func noQuestion(t *testing.T, after string) {
	t.Helper()
	var text string
	onMain(t, func() { text = webviewtest.AnswerQuestion(webviewtest.Close) })
	if text != "" {
		t.Errorf("%s: a question: %q", after, text)
	}
}

// The user says once whether the page gets the camera, and it never gets more.
func TestCameraAfterConsent(t *testing.T) {
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"), nil)
	withCameras(t, a)

	refusals := func(when string) {
		t.Helper()
		a.want("microphone "+when, look+"return name(soon(look({audio: true})))", "NotAllowedError")
		a.want("camera and microphone "+when, look+"return name(soon(look({audio: true, video: true})))", "NotAllowedError")
		a.want("location "+when, "return refused(() => soon(new Promise((yes, no) => navigator.geolocation.getCurrentPosition(yes, no))))", "refused")
		noQuestion(t, "refusals "+when)
	}
	refusals("before")

	// Two at once: one question.
	a.want("asking", look+"window.first = name(look({video: true})); window.second = name(look({video: {facingMode: 'environment'}})); return 'asked'", "asked")
	if got := answer(t, webviewtest.Allow); got != "Allow WorkFort to use your camera?" {
		t.Errorf("the question: %q", got)
	}
	a.want("allowed", "return [await soon(first), await soon(second)].join()", "video,video")
	a.want("again", video, "video")
	noQuestion(t, "once allowed")
	refusals("after")

	// What switches between cameras. They are in the list with their names while one runs.
	a.want("each camera", look+`const s = await navigator.mediaDevices.getUserMedia({video: true});
		const all = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'videoinput');
		s.getTracks().forEach(t => t.stop());
		const got = []; for (const d of all) got.push(await name(soon(look({video: {deviceId: {exact: d.deviceId}}}))));
		return all.length > 1 && all.every(d => d.deviceId && d.label) && got.every(x => x === 'video') ? 'works' : JSON.stringify([all, got])`, "works")
}

func TestCameraRefused(t *testing.T) {
	for what, how := range map[string]webviewtest.Choice{"Deny": webviewtest.Deny, "the default": webviewtest.Default, "closed": webviewtest.Close} {
		t.Run(what, func(t *testing.T) {
			a := launch(t, filepath.Join(t.TempDir(), "scope.db"), nil)
			withCameras(t, a)
			a.want("asking", look+"window.first = name(look({video: true})); return 'asked'", "asked")
			answer(t, how)
			a.want("refused", "return soon(first)", "NotAllowedError")
			a.want("again", video, "NotAllowedError")
			noQuestion(t, "once refused")
		})
	}
}

// A window that goes takes its question along, and that is no answer.
func TestCameraQuestionGoesWithItsWindow(t *testing.T) {
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"), nil)
	withCameras(t, a)
	a.want("asking", look+"name(look({video: true})); return 'asked'", "asked")
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		asked := false
		if onMain(t, func() { asked = webviewtest.Asking() }); asked {
			break
		}
		if time.Now().After(end) {
			t.Fatal("no question")
		}
	}
	a.window.Close()
	asked, still := true, cameraUnasked
	onMain(t, func() {})
	onMain(t, func() { asked, still = webviewtest.Asking(), cameraAnswer })
	if asked || still != cameraUnasked {
		t.Errorf("a question: %v, the answer: %d", asked, still)
	}
}

// Another window has no camera, also once the user let the main one have it. Nor does a
// preview in the main one.
func TestCameraIsForTheShellOnly(t *testing.T) {
	f := testfort.New(t)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	redirect := "http://" + ln.Addr().String() + "/auth/callback"
	ln.Close()
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"), browser(t))
	r := openApproval(t)
	withCameras(t, a)
	onMain(t, func() { cameraAnswer = cameraAllowed; webviewtest.PretendDevices(r.window.handle()) })
	a.want("control: the page", video, "video")
	if got := r.ask(t, r.window, video); got != "NotAllowedError" {
		t.Errorf("an approval window: %q", got)
	}

	a.want("sign-in", "window.done = new Promise(yes => addEventListener('workfort:signed-in', e => yes(e.detail.error ?? 'signed in'), {once: true}));"+
		"const login = await (await call('start_fort_login', {fort: 'home', fortUrl: "+quote(f.URL)+", redirectUri: "+quote(redirect)+"})).json();"+
		"await call('open_external_url', {url: login.auth_url}); return soon(window.done, 15000)", "signed in")
	for _, allow := range []string{"", "camera; microphone"} {
		got := a.main(`const r = await fetch('/forts/home/api/previews', {method: 'POST', body: '{"preview_ref":"ref-1"}', headers: {'Content-Type': 'application/json', 'X-Workfort-Loopback': host.token}});
			if (r.status !== 201) return r.status + await r.text();
			const preview = await r.json();
			const all = []; const told = new Promise(yes => addEventListener('message', e => { if (/^(camera|inner \w+) (reached|refused)/.test(e.data.preview)) all.push(e.data.preview); if (all.length === 3) yes(all.sort().join()) }));
			const f = document.createElement('iframe'); f.allow = ` + quote(allow) + `; f.src = preview.launch_url; document.body.append(f);
			try { return await soon(told, 10000) } finally { f.remove() }`)
		if strings.Contains(got, "reached") || strings.Count(got, "refused") != 3 {
			t.Errorf("a preview in a frame with allow=%q: %q", allow, got)
		}
	}
	noQuestion(t, "the preview")
}
