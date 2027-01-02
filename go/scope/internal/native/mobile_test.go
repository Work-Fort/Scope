// SPDX-License-Identifier: Apache-2.0

package native

import (
	"archive/zip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
	"github.com/Work-Fort/Scope/go/scope/internal/store"
)

func apk(t *testing.T, files map[string]string) string {
	name := filepath.Join(t.TempDir(), "base.apk")
	f, err := os.Create(name)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	z := zip.NewWriter(f)
	for path, text := range files {
		w, _ := z.Create(path)
		io.WriteString(w, text)
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	return name
}

func TestAndroid(t *testing.T) {
	ctx, dir := context.Background(), t.TempDir()
	t.Setenv("WORKFORT_CA_BUNDLE", "")
	t.Setenv("TMPDIR", dir)
	var asked []string
	a := NewAndroid(func(method string, args []byte) ([]byte, error) {
		asked = append(asked, method+" "+string(args))
		return []byte(`{"seen":true}`), nil
	})
	c := AndroidConfig{Database: filepath.Join(dir, "scope.db"), Shell: "assets/shell", Temp: dir,
		Package: apk(t, map[string]string{"assets/other/index.html": "no"})}
	if err := a.Start(ctx, c); err == nil {
		t.Fatal("started without a shell")
	}
	c.Package = apk(t, map[string]string{"assets/shell/index.html": "<p>shell", "assets/shell/assets/_a.js": "let a = 1",
		"assets/sudo/sudo-approval.html": "sudo", "classes.dex": "code"})
	for range 2 { // the activity and the service both ask for it
		if err := a.Start(ctx, c); err != nil {
			t.Fatal(err)
		}
	}
	defer a.host.Close()

	v, err := a.Call("bootstrap", []byte("{}"))
	if err != nil {
		t.Fatal(err)
	}
	b := v.(loopback.Bootstrap)
	cookie := ""
	send := func(method, path, body string, h map[string]string) (int, http.Header, string) {
		t.Helper()
		host := strings.TrimPrefix(b.Origin, "http://")
		r, _ := http.NewRequest(method, "http://127.0.0.1"+host[strings.LastIndex(host, ":"):]+path, strings.NewReader(body))
		r.Host = host
		r.Header.Set("Cookie", cookie)
		for k, v := range h {
			r.Header.Set(k, v)
		}
		resp, err := http.DefaultTransport.RoundTrip(r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		out, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, resp.Header, string(out)
	}
	status, h, body := send("GET", "/", "", map[string]string{loopback.BootHeader: b.Boot, "Sec-Fetch-Site": "none", "Sec-Fetch-Dest": "document"})
	if status != 200 || body != "<p>shell" {
		t.Fatalf("the shell: %d %q", status, body)
	}
	policy := h.Get("Content-Security-Policy")
	for _, want := range []string{"'wasm-unsafe-eval'", "media-src 'self' https:"} {
		if !strings.Contains(policy, want) {
			t.Errorf("the page may not use %s: %s", want, policy)
		}
	}
	cookie, _, _ = strings.Cut(h.Get("Set-Cookie"), ";")
	script := map[string]string{"Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "script"}
	if status, h, body = send("GET", "/assets/_a.js", "", script); status != 200 || body != "let a = 1" || !strings.HasPrefix(h.Get("Content-Type"), "text/javascript") {
		t.Errorf("a script: %d %q %q", status, body, h.Get("Content-Type"))
	}
	script["Range"] = "bytes=4-4"
	if status, _, body = send("GET", "/assets/_a.js", "", script); status != 206 || body != "a" {
		t.Errorf("a part of it: %d %q", status, body)
	}
	for _, path := range []string{"/../sudo/sudo-approval.html", "/../../classes.dex", "/assets"} {
		if _, _, body = send("GET", path, "", script); body == "sudo" || body == "code" {
			t.Errorf("%s left the shell's folder: %q", path, body)
		}
	}

	page := map[string]string{"Origin": b.Origin, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty", loopback.TokenHeader: b.Token}
	if status, _, body = send("POST", "/_host/invoke", `{"command":"android_state"}`, page); status != 200 || !strings.Contains(body, `"seen":true`) {
		t.Errorf("a command: %d %q", status, body)
	}
	if status, _, body = send("POST", "/_host/invoke", `{"command":"open_external_url","args":{"url":"https://a.example/?x=1&y=2"}}`, page); status != 200 {
		t.Errorf("a link: %d %q", status, body)
	}
	if last := asked[len(asked)-1]; !strings.HasPrefix(last, "open_url ") || !strings.Contains(last, "a.example") {
		t.Errorf("Kotlin was asked: %q", last)
	}

	if !a.ApplyFrame("", "sharkfin", `{"id":"7","title":"hello"}`) || !a.MarkRead("", "sharkfin", 7) {
		t.Error("a notification was not stored")
	}
	if v, err := a.Call("notification_auth", []byte("{}")); v != nil || err != nil {
		t.Errorf("signed out: %v %v", v, err)
	}
	if _, err := a.Call("anything", []byte("{}")); err == nil {
		t.Error("an unknown method was answered")
	}
}

// TestAndroidClient: what Kotlin says of the app. ClientInfoTest.kt has the other side.
func TestAndroidClient(t *testing.T) {
	answer := ""
	a := NewAndroid(func(method string, _ []byte) ([]byte, error) {
		if method != "client_info" {
			t.Errorf("asked for %s", method)
		}
		return []byte(answer), nil
	})
	for text, want := range map[string]domain.Client{
		`{"version":"0.193.2","os_version":"16","install_channel":"play-store","currency":"up_to_date","checked_at":1767340000000}`: {
			Platform: "android", Version: "0.193.2", OSVersion: "16", Channel: "play-store", Currency: domain.UpToDate, CheckedAt: time.UnixMilli(1767340000000)},
		`{"version":"0.193.2","os_version":"16","currency":"update_available","checked_at":1767340000000}`: {
			Platform: "android", Version: "0.193.2", OSVersion: "16", Currency: domain.UpdateAvailable, CheckedAt: time.UnixMilli(1767340000000)},
		`{"version":"0.193.2","os_version":"16","install_channel":"apk","currency":"unknown"}`: {
			Platform: "android", Version: "0.193.2", OSVersion: "16", Channel: "apk"},
	} {
		answer = text
		if got, err := a.client(t.Context()); err != nil || got != want {
			t.Errorf("%s: %+v %v", text, got, err)
		}
	}
	for _, answer = range []string{"", "null", "{}"} {
		if got, err := a.client(t.Context()); err == nil {
			t.Errorf("%q: %+v", answer, got)
		}
	}
}

// TestAndroidCommands: every service's interface can use these.
func TestAndroidCommands(t *testing.T) {
	for _, c := range androidCommands {
		if !strings.HasPrefix(c, "android_") {
			t.Errorf("%s could be taken for one of Go's or of Kotlin's own", c)
		}
		for _, word := range []string{"answer", "approve", "sign", "token", "secret", "pin", "auth"} {
			if strings.Contains(strings.TrimPrefix(c, "android_"), word) {
				t.Errorf("%s: approvals and secrets stay in native windows", c)
			}
		}
	}
	if len(androidCommands) == 0 {
		t.Error("no commands")
	}
}

// TestHardwareKeys: as nothing_runs_until_a_service_is_connected in Rust.
func TestHardwareKeys(t *testing.T) {
	a := NewAndroid(nil)
	if got := a.HardwareKeyStatus("req_1"); got != "none" {
		t.Errorf("before: %s", got)
	}
	b, _ := json.Marshal(a.HardwareKeyReview("req_1"))
	if string(b) != `{"error":"The service didn't answer: this fort has no hardware-key requests yet.","code":"service"}` {
		t.Errorf("review: %s", b)
	}
	if got := a.HardwareKeyStatus("req_1"); got != "service" {
		t.Errorf("after: %s", got)
	}
	for _, id := range []string{"", "a b", "../x", strings.Repeat("a", 65)} {
		if got := a.HardwareKeyStatus(id); got != "rejected" {
			t.Errorf("%q: %s", id, got)
		}
	}
	for i := range 1000 {
		a.HardwareKeyReview(strings.Repeat("r", 1+i%64) + "_")
	}
}

// TestAndroidOfflineOutbox: what the page queued is there after the process was ended.
func TestAndroidOfflineOutbox(t *testing.T) {
	ctx, dir := context.Background(), t.TempDir()
	t.Setenv("WORKFORT_CA_BUNDLE", "")
	t.Setenv("TMPDIR", dir)
	c := AndroidConfig{Database: filepath.Join(dir, "scope.db"), Shell: "assets/shell", Temp: dir,
		Package: apk(t, map[string]string{"assets/shell/index.html": "shell"})}
	db, err := store.Open(ctx, c.Database)
	if err != nil {
		t.Fatal(err)
	}
	// A fort without sign-in: its outbox is the local user's.
	if err := errors.Join(db.UpsertFort(ctx, domain.Fort{Name: "default", Local: true}), db.Close()); err != nil {
		t.Fatal(err)
	}
	for start, command := range []string{`{"command":"outbox_put","args":{"service":"sharkfin","id":"m-1","payload":{"text":"hi"}}}`, `{"command":"outbox_open","args":{"service":"sharkfin"}}`} {
		a := NewAndroid(func(string, []byte) ([]byte, error) { return nil, nil })
		if err := a.Start(ctx, c); err != nil {
			t.Fatal(err)
		}
		b := a.host.Bootstrap()
		host := strings.TrimPrefix(b.Origin, "http://")
		send := func(method, path, body string, h map[string]string) *http.Response {
			t.Helper()
			r, _ := http.NewRequest(method, "http://127.0.0.1"+host[strings.LastIndex(host, ":"):]+path, strings.NewReader(body))
			r.Host = host
			for k, v := range h {
				r.Header.Set(k, v)
			}
			resp, err := http.DefaultTransport.RoundTrip(r)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { resp.Body.Close() })
			return resp
		}
		page := send("GET", "/", "", map[string]string{loopback.BootHeader: b.Boot, "Sec-Fetch-Site": "none", "Sec-Fetch-Dest": "document"})
		cookie, _, _ := strings.Cut(page.Header.Get("Set-Cookie"), ";")
		resp := send("POST", "/_host/invoke", command, map[string]string{"Origin": b.Origin, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty", "Cookie": cookie, loopback.TokenHeader: b.Token})
		body, _ := io.ReadAll(resp.Body)
		if got := string(body); !strings.Contains(got, `"status":"ok"`) || start == 1 && !strings.Contains(got, `"id":"m-1","payload":{"text":"hi"}`) {
			t.Errorf("start %d: %d %s", start, resp.StatusCode, got)
		}
		if err := a.host.Close(); err != nil {
			t.Fatal(err)
		}
	}
}
