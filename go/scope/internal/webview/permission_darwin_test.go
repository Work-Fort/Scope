// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package webview

import (
	"net/url"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/webview/webviewtest"
)

// The delegate of a real window lets WebKit ask the user about the camera for the page
// itself, and denies all else whatever the machine has: the request is the test's own.
func TestPermissionsAreDenied(t *testing.T) {
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"), nil)
	r := openApproval(t)
	at := func(origin string) (string, int) {
		u, err := url.Parse(origin)
		if err != nil {
			t.Fatal(err)
		}
		port, _ := strconv.Atoi(u.Port())
		return u.Hostname(), port
	}
	host, port := at(a.boot.Origin)
	previewHost, previewPort := at(a.boot.PreviewOrigin)
	approvalHost, approvalPort := at(r.boot.Origin)
	for _, x := range []struct {
		what     string
		w        *Window
		protocol string
		host     string
		port     int
		main     bool
		devices  webviewtest.Devices
		want     webviewtest.Answer
	}{
		{"camera", a.window, "http", host, port, true, webviewtest.Camera, webviewtest.Prompted},
		{"microphone", a.window, "http", host, port, true, webviewtest.Microphone, webviewtest.Denied},
		{"camera and microphone", a.window, "http", host, port, true, webviewtest.CameraAndMicrophone, webviewtest.Denied},
		{"a frame of the page", a.window, "http", host, port, false, webviewtest.Camera, webviewtest.Denied},
		{"a preview", a.window, "http", previewHost, previewPort, false, webviewtest.Camera, webviewtest.Denied},
		{"a preview as the page", a.window, "http", previewHost, previewPort, true, webviewtest.Camera, webviewtest.Denied},
		{"another port", a.window, "http", host, port + 1, true, webviewtest.Camera, webviewtest.Denied},
		{"another scheme", a.window, "https", host, port, true, webviewtest.Camera, webviewtest.Denied},
		{"a website", a.window, "https", "example.com", 0, true, webviewtest.Camera, webviewtest.Denied},
		{"an approval window", r.window, "http", approvalHost, approvalPort, true, webviewtest.Camera, webviewtest.Denied},
	} {
		c := make(chan webviewtest.Answer, 1)
		Do(func() { c <- webviewtest.AskPermission(x.w.handle(), x.protocol, x.host, x.port, x.main, x.devices) })
		select {
		case got := <-c:
			if got != x.want {
				t.Errorf("%s: %d, want %d", x.what, got, x.want)
			}
		case <-time.After(10 * time.Second):
			t.Fatal("no answer")
		}
	}
}
