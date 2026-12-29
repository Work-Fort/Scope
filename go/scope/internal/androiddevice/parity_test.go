// SPDX-License-Identifier: Apache-2.0

// Package androiddevice runs the Android app on the Go core on a real phone. See
// docs/plans/go-android-parity-report.md for how to run it.
package androiddevice

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"crypto/x509"
	"encoding/asn1"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

const (
	apkURL   = "https://github.com/termux/termux-boot/releases/download/v0.8.1/termux-boot-app_v0.8.1%2Bgithub.debug.apk"
	apkName  = "termux-boot-app"
	videoURL = "https://github.com/ultralytics/assets/releases/download/v0.0.0/solutions_ci_demo.mp4"
)

// signedLink is the storage's signed link that a public release file leads to.
func signedLink(t *testing.T, from string) string {
	c := http.Client{Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := c.Get(from)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	to := resp.Header.Get("Location")
	if !strings.HasPrefix(to, "https://") || !strings.Contains(to, "sig=") {
		t.Fatalf("%s gives no signed link", from)
	}
	return to
}

// signer recovers the P-256 key that made a signature, by its fingerprint.
func signer(message, signature []byte, keyID string) bool {
	var rs struct{ R, S *big.Int }
	if _, err := asn1.Unmarshal(signature, &rs); err != nil {
		return false
	}
	curve := elliptic.P256()
	n, p := curve.Params().N, curve.Params().P
	hash := sha256.Sum256(message)
	// y² = x³ - 3x + b
	y2 := new(big.Int).Exp(rs.R, big.NewInt(3), p)
	y2.Sub(y2, new(big.Int).Mul(rs.R, big.NewInt(3))).Add(y2, curve.Params().B).Mod(y2, p)
	y := new(big.Int).ModSqrt(y2, p)
	if y == nil {
		return false
	}
	inv := new(big.Int).ModInverse(rs.R, n)
	u1 := new(big.Int).Mul(new(big.Int).Neg(new(big.Int).SetBytes(hash[:])), inv)
	u2 := new(big.Int).Mul(rs.S, inv)
	gx, gy := curve.ScalarBaseMult(u1.Mod(u1, n).Bytes())
	for _, side := range []*big.Int{y, new(big.Int).Sub(p, y)} {
		rx, ry := curve.ScalarMult(rs.R, side, u2.Mod(u2, n).Bytes())
		x, y := curve.Add(gx, gy, rx, ry)
		key := &ecdsa.PublicKey{Curve: curve, X: x, Y: y}
		spki, err := x509.MarshalPKIXPublicKey(key)
		if err == nil && digest(spki) == keyID && ecdsa.VerifyASN1(key, hash[:], signature) {
			return true
		}
	}
	return false
}

// TestReleaseParity needs a phone that is unlocked and stays awake.
func TestReleaseParity(t *testing.T) {
	d := device{os.Getenv("SCOPE_ANDROID_SERIAL"), "app.workfort.android.next"}
	apk := os.Getenv("SCOPE_ANDROID_APK")
	if d.serial == "" || apk == "" || os.Getenv("SCOPE_PARITY_PRIVATE_URL") == "" {
		t.Skip("SCOPE_ANDROID_SERIAL, SCOPE_ANDROID_APK and SCOPE_PARITY_PRIVATE_URL are not set")
	}
	f := newFort(t)
	d.adb(t, "reverse", "tcp:"+f.port, "tcp:"+f.port)
	t.Cleanup(func() { d.try("reverse", "--remove", "tcp:"+f.port) })
	d.try("uninstall", d.app)
	d.adb(t, "install", apk)
	t.Cleanup(func() {
		if os.Getenv("SCOPE_PARITY_KEEP") == "" {
			d.try("uninstall", d.app)
		}
	})
	if strings.Contains(d.sh("dumpsys package "+d.app+" | grep -i flags="), "DEBUGGABLE") {
		t.Error("this isn't a release build")
	}
	d.adb(t, "logcat", "-c")
	d.sh("pm grant " + d.app + " android.permission.POST_NOTIFICATIONS")

	step := func(name string, run func(t *testing.T)) bool {
		return t.Run(name, func(t *testing.T) {
			start := time.Now()
			defer func() {
				if t.Failed() {
					d.shot("failed-" + name)
				}
				t.Logf("%s: failed=%v in %s", name, t.Failed(), time.Since(start).Round(time.Second))
			}()
			run(t)
		})
	}
	// must ends the test when what everything else needs doesn't work.
	must := func(name string, run func(t *testing.T)) {
		if !step(name, run) {
			t.FailNow()
		}
	}
	eval := func(t *testing.T, js string, out any) {
		t.Helper()
		if err := f.eval(js, out); err != nil {
			t.Fatal(err)
		}
	}
	// signInPage goes from the sign-in form to the fort's page in the browser.
	signInPage := func(t *testing.T) {
		field, ok := node{}, false
		d.wait(t, "the sign-in form", 40*time.Second, func() bool {
			field, ok = find(d.screen(), func(n node) bool { return n.Class == "android.widget.EditText" && n.Package == d.app })
			return ok
		})
		if field.Text != f.URL {
			d.tapNode(field)
			d.sh("input keycombination 113 29; input keyevent 67") // all of it, away
			d.sh("input text " + f.URL)
			d.sh("input keyevent 111")
		}
		d.wait(t, "the button", 15*time.Second, func() bool { // the heading says the same
			n, ok := find(d.screen(), func(n node) bool { return n.Class == "android.widget.Button" && named("Sign In")(n) })
			if ok {
				d.tapNode(n)
			}
			return ok
		}, func() string { return text(d.screen()) })
		d.wait(t, "a Custom Tab", 30*time.Second, func() bool {
			if n, ok := find(d.screen(), named("Continue over HTTP")); ok {
				d.tapNode(n)
			}
			return strings.Contains(d.focus(), "chrome")
		}, func() string { return text(d.screen()) })
		d.shot("custom-tab")
		d.leave(t)
		d.tap(t, "Copy sign-in link")
		fields := func() (all []node) {
			for _, n := range d.screen() {
				if n.Class == "android.widget.EditText" && n.Package == d.app {
					all = append(all, n)
				}
			}
			return all
		}
		link := ""
		d.wait(t, "the sign-in link", 20*time.Second, func() bool {
			all := fields()
			if len(all) < 2 {
				return false
			}
			if link = all[1].Text; strings.HasPrefix(link, "https://") {
				return true
			}
			d.tapNode(all[1])
			d.sh("input keyevent 279") // paste
			return false
		})
		u, err := url.Parse(link)
		if err != nil {
			t.Fatal(err)
		}
		f.mu.Lock()
		pages := len(f.callbacks)
		f.mu.Unlock()
		d.sh("am start -W -a android.intent.action.VIEW -d '" + f.URL + "/authorize?" + u.RawQuery + "' com.android.chrome")
		d.wait(t, "the fort's sign-in page", 30*time.Second, func() bool { f.mu.Lock(); defer f.mu.Unlock(); return len(f.callbacks) > pages })
		time.Sleep(2 * time.Second)
	}
	// back answers Android's question which of the installed apps gets the link.
	back := func(t *testing.T) {
		d.wait(t, "the app in front", 30*time.Second, func() bool {
			if strings.Contains(d.focus(), d.app) {
				return true
			}
			all := d.screen()
			if n, ok := find(all, named("Just once")); ok && strings.Contains(text(all), "Open with WorkFort Preview") {
				d.tapNode(n)
			} else if n, ok := find(all, named("WorkFort Preview")); ok {
				d.tapNode(n)
			} else if n, ok := find(all, named("Continue|Open")); ok {
				d.tapNode(n)
			}
			return false
		}, func() string { return text(d.screen()) })
	}
	open := func(t *testing.T, name string) { // a service from the shell's menu
		// A notification that drops in may be in the way for a moment.
		d.wait(t, name+" in the menu", 40*time.Second, func() bool {
			all := d.screen()
			if n, ok := find(all, named(`(Online )?`+name+`(,.*)?`)); ok && strings.Contains(text(all), "Service status") {
				d.tapNode(n)
				return true
			}
			if n, ok := find(all, named(`Open app launcher.*`)); ok {
				d.tapNode(n)
			}
			return false
		}, func() string { return text(d.screen()) })
	}
	const api = "/forts/default/api"

	must("sign-in form", func(t *testing.T) { d.launch(); d.see(t, "Fort Address.*"); d.shot("sign-in") })
	step("wrong state is refused", func(t *testing.T) {
		signInPage(t)
		d.sh("input tap 540 1700")
		back(t)
		d.see(t, "OIDC state mismatch")
		d.shot("wrong-state")
		if n := f.Exchanged(); n != 0 {
			t.Errorf("%d codes were exchanged", n)
		}
	})
	step("callback after the app was ended is refused", func(t *testing.T) {
		d.stop()
		d.launch()
		signInPage(t)
		f.mu.Lock()
		late := f.callbacks[len(f.callbacks)-1]
		f.mu.Unlock()
		d.stop()
		d.sh("am start -W -a android.intent.action.VIEW -c android.intent.category.BROWSABLE -d '" + late + "' " + d.app)
		d.see(t, "No pending OIDC login for this fort.*")
		if n := f.Exchanged(); n != 0 {
			t.Errorf("%d codes were exchanged", n)
		}
	})
	must("sign-in with PKCE through a Custom Tab", func(t *testing.T) {
		signInPage(t)
		d.sh("input tap 540 800")
		back(t)
		d.wait(t, "the code's exchange", 30*time.Second, func() bool { return f.Exchanged() == 1 })
	})
	must("the probe runs in the shell's page", func(t *testing.T) {
		time.Sleep(2 * time.Second)
		d.shot("signed-in")
		open(t, "Probe")
		var at string
		eval(t, `return location.pathname`, &at)
		t.Log(at)
	})
	step("GET, POST, upload and WebSocket", func(t *testing.T) {
		var got map[string]any
		eval(t, `
			const api = '`+api+`/sharkfin/api/v1', out = {};
			const read = async (r) => [r.status, r.headers.get('X-Upload'), await r.text()];
			out.get = await read(await fetch(api + '/messages?limit=2&q=a%20b', { headers: { 'X-Probe': '1' } }));
			out.post = await read(await fetch(api + '/messages', { method: 'POST', body: '{"text":"hé"}' }));
			const file = new Uint8Array(60000).map((_, i) => i * 7);
			out.upload = await read(await fetch(api + '/upload', { method: 'POST', body: file }));
			out.hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', file))].map((b) => b.toString(16).padStart(2, '0')).join('');
			out.socket = await new Promise((resolve, reject) => {
				const s = new WebSocket(location.origin.replace('http', 'ws') + '/forts/default/ws/sharkfin/api/v1/ws');
				s.onopen = () => s.send('live'); s.onmessage = (e) => { resolve(e.data); s.close(); };
				s.onerror = () => reject('socket'); setTimeout(() => reject('late'), 9000);
			}).catch(String);
			return out;`, &got)
		if s := fmt.Sprint(got["get"]); s != "[200 kept GET /sf/api/v1/messages?limit=2&q=a%20b ]" {
			t.Error(s)
		}
		if s := fmt.Sprint(got["post"]); !strings.Contains(s, `[201 kept`) || !strings.Contains(s, `{"text":"hé"}`) {
			t.Error(s)
		}
		if s := fmt.Sprint(got["upload"]); !strings.Contains(s, fmt.Sprint("60000 ", got["hash"])) {
			t.Error(s, got["hash"])
		}
		if got["socket"] != "live" {
			t.Error(got["socket"])
		}
		for _, r := range f.Take() {
			if r.Leaked {
				t.Errorf("a loopback secret reached the service: %s", r.Path)
			}
		}
	})
	for _, ui := range []struct{ name, label string }{{"sharkfin", "Chat"}, {"flow", "Flow"}, {"hive", "Hive"}, {"combine", "Combine"}} {
		step("the real "+ui.label+" UI in the shell", func(t *testing.T) {
			if realUI(ui.name) == "" {
				t.Skip("SCOPE_PARITY_UI_" + strings.ToUpper(ui.name) + " is not set")
			}
			open(t, ui.label)
			time.Sleep(4 * time.Second)
			var got struct {
				Path, Text string
				Files      int
				Unavail    bool
			}
			eval(t, `return { Path: location.pathname, Text: document.querySelector('main')?.innerText.slice(0, 300) ?? document.body.innerText.slice(0, 300),
				Files: performance.getEntriesByType('resource').filter((r) => r.name.includes('/api/`+ui.name+`/ui/')).length,
				Unavail: !!document.querySelector('.shell-unavailable') }`, &got)
			t.Logf("%+v", got)
			d.shot("ui-" + ui.name)
			if got.Files < 2 || got.Unavail {
				t.Error("it isn't shown")
			}
		})
	}
	step("the page can't approve", func(t *testing.T) {
		var got map[string]any
		eval(t, `
			const out = { sudo: typeof window.WorkFortSudo, host: JSON.stringify(window.__WORKFORT_HOST__), tauri: typeof window.__TAURI_INTERNALS__,
				bridge: Object.keys(window.WorkFortAndroid).filter((k) => /approve|answer|sign|token/i.test(k)) };
			const invoke = async (command, args) => { const r = await fetch('/_host/invoke', { method: 'POST', body: JSON.stringify({ command, args }) }); return r.status; };
			for (const c of ['sudo_approval_answer', 'sudo_approval_state', 'android_sudo_answer', 'notification_auth', 'bootstrap', 'open_url', 'auth_changed'])
				out[c] = await invoke(c, { id: 'x', approve: true });
			out.control = await invoke('android_state', {});
			return out;`, &got)
		t.Log(got)
		for _, c := range []string{"sudo_approval_answer", "sudo_approval_state", "android_sudo_answer", "notification_auth", "bootstrap", "open_url", "auth_changed"} {
			if got[c] != 403.0 {
				t.Errorf("%s: %v", c, got[c])
			}
		}
		if got["control"] != 200.0 || got["sudo"] != "undefined" || got["tauri"] != "undefined" || strings.Contains(fmt.Sprint(got["host"]), "token") || len(got["bridge"].([]any)) > 0 {
			t.Error(got)
		}
	})
	step("other apps can't open the approval windows", func(t *testing.T) {
		for _, name := range []string{"SudoApprovalActivity", "HardwareKeyActivity"} {
			out := d.sh("am start -W -n " + d.app + "/com.workfort.app." + name)
			if !strings.Contains(out, "not exported") {
				t.Errorf("%s: %s", name, out)
			}
		}
		out := d.sh("am broadcast -n " + d.app + "/com.workfort.app.SudoAnswerReceiver -a com.workfort.app.action.SUDO_APPROVE --es key x")
		if log := d.sh("logcat -d | grep 'Permission Denial.*SudoAnswerReceiver' | tail -1"); log == "" {
			t.Errorf("SudoAnswerReceiver: %s", out)
		}
		if out := d.sh("am start -W -n " + d.app + "/com.workfort.app.MainActivity"); strings.Contains(out, "not exported") {
			t.Errorf("control: %s", out)
		}
	})
	for _, approve := range []bool{true, false} {
		answer, item := map[bool]string{true: "Approve", false: "Deny"}[approve], map[bool]string{true: "wi_parity1", false: "wi_parity2"}[approve]
		step("sudo request: "+answer, func(t *testing.T) {
			f.ask(item, "--parity-"+strings.ToLower(answer))
			eval(t, `return (await fetch('/_host/invoke', { method: 'POST', body: JSON.stringify({ command: 'android_sudo_open', args: { view: 'list' } }) })).status`, nil)
			d.inFront(t, "SudoApprovalActivity")
			d.tap(t, `.*--parity-`+strings.ToLower(answer)+`.*`)
			d.see(t, answer)
			d.shot("sudo-" + strings.ToLower(answer))
			d.tap(t, answer)
			d.wait(t, "the answer in Flow", 25*time.Second, func() bool { return f.answer(item) != "" }, func() string { return text(d.screen()) })
			path, body, _ := strings.Cut(f.answer(item), " ")
			if want := map[bool]string{true: "approve", false: "reject"}[approve]; path != want {
				t.Errorf("%s, not %s", path, want)
			}
			var sent struct {
				Signature struct{ Statement, Signature, Key_ID string } `json:"signature"`
			}
			json.Unmarshal([]byte(body), &sent)
			s := sent.Signature
			if !strings.Contains(string(b64(s.Statement)), "req-"+item) || !signer(b64(s.Statement), b64(s.Signature), s.Key_ID) {
				t.Errorf("not signed by the phone's key: %s", body)
			}
			d.sh("am start -W -n " + d.app + "/com.workfort.app.MainActivity")
			if strings.Contains(d.focus(), "SudoApprovalActivity") {
				d.sh("input keyevent 4")
			}
		})
	}
	step("background notifications", func(t *testing.T) {
		d.wait(t, "both streams", 20*time.Second, func() bool { return f.notify("sharkfin", nil) == 1 && f.notify("flow", nil) == 1 },
			func() string { return fmt.Sprint(f.notify("sharkfin", nil), f.notify("flow", nil)) })
		d.sh("input keyevent 3")
		time.Sleep(2 * time.Second)
		shown := func() string {
			return d.sh("dumpsys notification --noredact | grep -E 'NotificationRecord.*" + d.app + "|channel=NotificationChannel|android.title='")
		}
		f.notify("sharkfin", map[string]any{"id": "501", "channel": "parity", "title": "Parity chat", "body": "from the test", "urgency": "active", "route": "/chat?channel=parity"})
		f.notify("flow", map[string]any{"id": "601", "channel": "wi_1", "title": "Parity flow", "body": "from the test", "urgency": "active", "route": "/flow/work-items/wi_1"})
		d.wait(t, "both notifications", 20*time.Second, func() bool {
			s := shown()
			return strings.Contains(s, "Parity chat") && strings.Contains(s, "Parity flow")
		}, shown)
		t.Log(d.sh("dumpsys notification --noredact | grep -A45 'NotificationRecord.*" + d.app + "' | grep -E 'NotificationRecord|mSound|android.title|channelId|effectiveNotificationChannel' | cut -c1-330"))
		channels := d.sh("dumpsys notification --noredact | sed -n '/AppSettings: " + d.app + "/,/AppSettings:/p' | grep -oE \"NotificationChannel\\{mId='[^']*', mName=[^,]*|mSound=[^,]*\"")
		t.Log(channels)
		d.launch()
		var bell []string
		d.wait(t, "the bell", 15*time.Second, func() bool {
			f.eval(`return [document.querySelector('.notification-badge')?.textContent.trim() ?? '', JSON.stringify(await (await fetch('/api/notifications')).json())]`, &bell)
			return len(bell) == 2 && bell[0] == "2" && strings.Contains(bell[1], "Parity chat") && strings.Contains(bell[1], "Parity flow")
		}, func() string { return fmt.Sprint(bell) })
		d.shot("bell")
		f.notify("sharkfin", map[string]any{"type": "dismiss", "channel": "parity", "up_to_id": "501"})
		d.wait(t, "the chat's notification to go", 15*time.Second, func() bool { return !strings.Contains(shown(), "Parity chat") }, shown)
		d.wait(t, "the bell to follow", 15*time.Second, func() bool {
			f.eval(`return [document.querySelector('.notification-badge')?.textContent.trim() ?? '']`, &bell)
			return len(bell) == 1 && bell[0] == "1"
		}, func() string { return fmt.Sprint(bell) })
		if !strings.Contains(shown(), "Parity flow") {
			t.Error("the other service's went too")
		}
	})
	step("signed HTTPS video plays and seeks", func(t *testing.T) {
		f.mu.Lock()
		f.signed["video"] = signedLink(t, videoURL)
		f.mu.Unlock()
		open(t, "Probe")
		var got map[string]any
		eval(t, `
			const v = document.getElementById('parity-video');
			const once = (n) => new Promise((ok, no) => { v.addEventListener(n, ok, { once: true }); v.addEventListener('error', () => no(new Error('media ' + v.error?.code + ' ' + v.error?.message)), { once: true }); setTimeout(() => no(new Error('late ' + n)), 25000); });
			const ready = once('loadedmetadata'); v.src = '`+api+`/probe/file/video'; await ready;
			await v.play(); const to = v.duration * 0.8; const seeked = once('seeked'); v.currentTime = to; await seeked;
			return { duration: v.duration, to, at: v.currentTime, ready: v.readyState, width: v.videoWidth };`, &got)
		t.Log(got)
		d.shot("video")
		if at, to := got["at"].(float64), got["to"].(float64); at < to-1 || at > to+2 {
			t.Error("it didn't seek")
		}
		if f.redirects["video"] == 0 {
			t.Error("the video didn't come through the link")
		}
	})
	step("signed HTTPS download of an APK", func(t *testing.T) {
		f.mu.Lock()
		f.signed["app.apk"] = signedLink(t, apkURL)
		f.mu.Unlock()
		defer d.sh("rm -f /sdcard/Download/" + apkName + "*")
		eval(t, `const a = document.createElement('a'); a.href = '`+api+`/probe/file/app.apk'; a.download = ''; document.body.append(a); a.click(); a.remove(); return 1`, nil)
		size := ""
		d.wait(t, "the file", 60*time.Second, func() bool {
			size = d.sh("stat -c %s /sdcard/Download/" + apkName + "* 2>/dev/null")
			return size == "743812"
		}, func() string { return size + d.sh("ls -la /sdcard/Download | tail -5") })
		t.Log(d.sh("sha256sum /sdcard/Download/" + apkName + "*"))
	})
	step("file picker", func(t *testing.T) {
		d.sh("echo parity-upload-content > /sdcard/Download/parity-upload.txt")
		defer d.sh("rm -f /sdcard/Download/parity-upload.txt")
		d.sh("am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file:///sdcard/Download/parity-upload.txt")
		choose := func() {
			n, ok := find(d.screen(), func(n node) bool {
				return strings.Contains(n.Text+n.Desc, "Choose File") || n.Class == "android.widget.Button" && strings.Contains(n.Text, "file")
			})
			if !ok {
				t.Fatalf("no file field: %s", text(d.screen()))
			}
			d.tapNode(n)
			d.wait(t, "the system's chooser", 15*time.Second, func() bool { return !strings.Contains(d.focus(), "MainActivity") }, d.focus)
		}
		choose()
		t.Log(d.focus())
		d.shot("picker")
		for i := 0; i < 3 && !strings.Contains(d.focus(), "MainActivity"); i++ {
			d.sh("input keyevent 4")
			time.Sleep(time.Second)
		}
		var count int
		eval(t, `return document.getElementById('parity-file').files.length`, &count)
		if count != 0 {
			t.Error("a cancelled chooser gave a file")
		}
		choose()
		for i := 0; i < 20 && !strings.Contains(d.focus(), "MainActivity"); i++ {
			all := d.screen()
			if n, ok := find(all, named(`parity-upload(\.txt)?.*`)); ok {
				d.tapNode(n)
			} else if n, ok := find(all, named("Files|Downloads")); ok {
				d.tapNode(n)
			} else if n, ok := find(all, named("Show roots")); ok {
				d.tapNode(n)
			}
			time.Sleep(time.Second)
		}
		var got []any
		eval(t, `const file = document.getElementById('parity-file').files[0]; if (!file) return ['none'];
			const r = await fetch('`+api+`/sharkfin/api/v1/upload', { method: 'POST', body: file }); return [file.name, file.size, r.status, await r.text()]`, &got)
		if s := fmt.Sprint(got); !strings.Contains(s, "parity-upload.txt 22 201") || !strings.Contains(s, "parity-upload-content") {
			t.Error(s)
		}
	})
	step("hardware key windows", func(t *testing.T) {
		var status any
		eval(t, `window.WorkFortAndroid.openCustomTab('https://example.com/.well-known/workfort/ceremony/cer_1'); return 1`, &status)
		d.inFront(t, "chrome")
		d.shot("ceremony-tab")
		d.leave(t)
		eval(t, `const r = await fetch('/_host/invoke', { method: 'POST', body: JSON.stringify({ command: 'android_hardware_key_open', args: { id: 'hk_parity' } }) }); return [r.status, await r.text()]`, &status)
		d.inFront(t, "HardwareKeyActivity")
		time.Sleep(time.Second)
		t.Log(status, text(d.screen()))
		d.sh("input keyevent 4")
		d.inFront(t, "MainActivity")
		eval(t, `const r = await fetch('/_host/invoke', { method: 'POST', body: JSON.stringify({ command: 'android_hardware_key_status', args: { id: 'hk_parity' } }) }); return [r.status, await r.text()]`, &status)
		t.Log(status)
	})
	step("user certificates in WebView and Go", func(t *testing.T) {
		private := os.Getenv("SCOPE_PARITY_PRIVATE_URL")
		if private == "" {
			t.Skip("SCOPE_PARITY_PRIVATE_URL is not set: an HTTPS fort with a CA that is installed on the phone")
		}
		var got map[string]any
		eval(t, `
			const load = (src) => new Promise((r) => { const i = new Image(); i.onload = () => r('loaded'); i.onerror = () => r('refused'); i.src = src; setTimeout(() => r('late'), 9000); });
			const opaque = (u) => fetch(u, { mode: 'no-cors' }).then((r) => r.type, (e) => String(e));
			const go = await fetch('/_host/invoke', { method: 'POST', body: JSON.stringify({ command: 'start_fort_login', args: { fort: 'parity-ca', fortUrl: '`+private+`', redirectUri: 'workfort://auth/callback' } }) });
			const answer = await go.json();
			return { webview: await opaque('`+private+`/ui/health'), untrusted: await opaque('https://self-signed.badssl.com/'), go: go.status, state: answer.status ?? answer.error };`, &got)
		// 404: Go trusted the server, which only isn't a fort.
		trusted := got["go"] == 200.0 || strings.Contains(fmt.Sprint(got["state"]), "returned 404")
		if got["webview"] != "opaque" || got["untrusted"] == "opaque" || !trusted {
			t.Error(got)
		}
		t.Log("webview:", got["webview"], "self-signed:", got["untrusted"], "go:", got["state"])
		t.Log(d.sh("logcat -d | grep UserCaExporter | grep -o 'Exported [0-9]* user CA' | tail -1"))
	})
	var origin string
	step("foreign pages, frames and other programs", func(t *testing.T) {
		eval(t, `return location.origin`, &origin)
		u, _ := url.Parse(origin)
		ask := func(headers string) string {
			return strings.SplitN(d.sh(fmt.Sprintf(`printf 'GET / HTTP/1.1\r\nHost: %s\r\n%sConnection: close\r\n\r\n' | nc -w 3 127.0.0.1 %s`, u.Host, headers, u.Port())), "\n", 2)[0]
		}
		for headers, want := range map[string]string{
			"": "401", `Origin: ` + origin + `\r\nSec-Fetch-Site: same-origin\r\nSec-Fetch-Dest: empty\r\n`: "401",
			`Origin: http://evil.example\r\n`: "403", `X-Workfort-Boot: guess\r\nSec-Fetch-Site: none\r\nSec-Fetch-Dest: document\r\n`: "401",
			`Cookie: workfort_loopback=guess\r\n`: "401",
		} {
			if got := ask(headers); !strings.Contains(got, want) {
				t.Errorf("another program with %q: %q", headers, got)
			}
		}
		t.Log("nc runs as", d.sh("id -u"), "the app as", d.sh("dumpsys package "+d.app+" | grep -m1 -oE '(appId|userId)=[0-9]+'"))
		var got map[string]any
		eval(t, `
			const frame = (src) => new Promise((r) => { const e = document.createElement('iframe'); let blocked = false;
				const no = (v) => { blocked = true; }; document.addEventListener('securitypolicyviolation', no);
				e.src = src; document.body.append(e); setTimeout(() => { document.removeEventListener('securitypolicyviolation', no); e.remove(); r(blocked ? 'blocked' : 'open'); }, 1500); });
			const here = location.href;
			return { control: (await fetch('/_host/invoke', { method: 'POST', body: '{"command":"get_shell_preferences"}' })).status,
				foreign: await frame('`+f.URL+`/foreign'), own: await frame(location.origin + '/'), stay: location.href === here };`, &got)
		if got["foreign"] != "blocked" || got["own"] != "blocked" || got["stay"] != true || got["control"] != 200.0 {
			t.Error(got)
		}
		d.sh("am start -W -a android.intent.action.VIEW -d '" + f.URL + "/foreign?target=" + url.QueryEscape(origin) + "' com.android.chrome")
		d.wait(t, "the foreign page", 40*time.Second, func() bool { f.mu.Lock(); defer f.mu.Unlock(); return f.foreign != "" })
		t.Log(f.foreign)
		var tried map[string]string
		json.Unmarshal([]byte(f.foreign), &tried)
		for name, result := range tried {
			if name == "control" && result != "read 200" || name != "control" && result != "refused" {
				t.Errorf("a foreign page's %s: %s", name, result)
			}
		}
		d.launch()
	})
	step("restart keeps the session and settings, not the secrets", func(t *testing.T) {
		eval(t, `const r = await fetch('/_host/invoke', { method: 'POST', body: JSON.stringify({ command: 'set_shell_preferences', args: { changes: { 'parity-setting': 'kept' } } }) }); return r.status`, nil)
		codes := f.Exchanged()
		d.stop()
		d.launch()
		open(t, "Probe")
		var got struct{ Origin, Preferences, Session string }
		eval(t, `const ask = async (command, args) => (await fetch('/_host/invoke', { method: 'POST', body: JSON.stringify({ command, args }) })).text();
			return { Origin: location.origin, Preferences: await ask('get_shell_preferences', {}), Session: await ask('check_oidc_session', { fort: 'default' }) }`, &got)
		if got.Origin == origin || !strings.Contains(got.Preferences, `"parity-setting":"kept"`) || !strings.Contains(got.Session, `"authenticated":true`) || f.Exchanged() != codes {
			t.Errorf("%s → %s: %s", origin, got.Origin, got.Session)
		}
		old, _ := url.Parse(origin)
		now, _ := url.Parse(got.Origin)
		if out := d.sh("printf 'GET / HTTP/1.1\\r\\nHost: " + old.Host + "\\r\\n\\r\\n' | nc -w 3 127.0.0.1 " + old.Port()); strings.Contains(out, "HTTP/1.1") {
			t.Errorf("the old address answers: %q", out)
		}
		if out := d.sh("printf 'GET / HTTP/1.1\\r\\nHost: " + old.Host + "\\r\\nConnection: close\\r\\n\\r\\n' | nc -w 3 127.0.0.1 " + now.Port()); !strings.Contains(out, "421") {
			t.Errorf("the old name at the new address: %q", out)
		}
	})
	step("a revoked session gives a real 401", func(t *testing.T) {
		f.Revoke()
		var got []any
		eval(t, `const r = await fetch('`+api+`/sharkfin/api/v1/messages'); return [r.status, await r.text()]`, &got)
		if got[0] != 401.0 {
			t.Error(got)
		}
	})
	step("no secrets in the log", func(t *testing.T) {
		var lines []string
		for _, line := range strings.Split(d.adb(t, "logcat", "-d"), "\n") {
			if !strings.Contains(line, " adbd ") { // repeats this test's own commands
				lines = append(lines, line)
			}
		}
		log := strings.Join(lines, "\n")
		f.mu.Lock()
		defer f.mu.Unlock()
		for s := range f.secrets {
			if strings.Contains(log, s) {
				t.Errorf("%s… is in the log", s[:6])
			}
		}
		for _, name := range []string{"X-Workfort-Boot", "workfort-token.", "workfort_loopback="} {
			if strings.Contains(log, name) {
				t.Errorf("%s is in the log", name)
			}
		}
		t.Logf("%d secrets looked for in %d lines", len(f.secrets), len(lines))
	})
}
