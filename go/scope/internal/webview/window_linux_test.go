// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package webview

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unsafe"
)

// handle is what webviewtest asks: the WebView.
func (w *Window) handle() unsafe.Pointer { return unsafe.Pointer(w.native.c.view) }

// browser puts a stand-in for the browser behind the real xdg-open call.
func browser(t *testing.T) func(string) error {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "xdg-open"), []byte("#!/bin/sh\nexec curl -sSL --max-time 10 -o /dev/null \"$1\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
	return Browse
}

func status(pid, field string) string {
	b, _ := os.ReadFile("/proc/" + pid + "/status")
	for _, line := range strings.Split(string(b), "\n") {
		if v, ok := strings.CutPrefix(line, field+":"); ok {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// The process that runs the page's code is in WebKit's sandbox: namespaces of its
// own, a system call filter, and none of the user's files.
func TestSandbox(t *testing.T) {
	home := t.TempDir()
	secret := filepath.Join(home, "secret")
	if err := os.WriteFile(secret, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	launch(t, filepath.Join(home, "scope.db"), nil)
	found := 0
	all, _ := filepath.Glob("/proc/[0-9]*")
	for _, dir := range all {
		pid := filepath.Base(dir)
		if status(pid, "Name") != "WebKitWebProces" || !ours(pid) { // the kernel cuts names
			continue
		}
		found++
		if n := len(strings.Fields(status(pid, "NSpid"))); n < 2 {
			t.Errorf("process %s has no PID namespace of its own", pid)
		}
		if got := status(pid, "Seccomp"); got != "2" {
			t.Errorf("process %s: Seccomp %s, want 2 (a filter)", pid, got)
		}
		if got := status(pid, "NoNewPrivs"); got != "1" {
			t.Errorf("process %s can gain privileges", pid)
		}
		for _, ns := range []string{"user", "mnt", "pid"} {
			mine, _ := os.Readlink("/proc/self/ns/" + ns)
			its, err := os.Readlink(dir + "/ns/" + ns)
			if err != nil || its == mine {
				t.Errorf("process %s: %s namespace %q (%v), ours is %q", pid, ns, its, err, mine)
			}
		}
		if _, err := os.Stat(dir + "/root/usr"); err != nil {
			t.Errorf("can't look into process %s: %v", pid, err)
		}
		if _, err := os.Stat(dir + "/root" + secret); err == nil {
			t.Errorf("process %s sees the user's files", pid)
		}
	}
	if found == 0 {
		t.Error("no web process found")
	}
}

// ours: pid descends from this process.
func ours(pid string) bool {
	for me := fmt.Sprint(os.Getpid()); pid != "" && pid != "0"; pid = status(pid, "PPid") {
		if pid == me {
			return true
		}
	}
	return false
}

// A hidden window loads its page, comes up where it was, and its close button asks.
func TestHiddenWindowAndItsPlace(t *testing.T) {
	r := openApproval(t) // a page that reports
	places, asked := make(chan Geometry, 64), make(chan bool, 1)
	w := openWindow(t, Options{Title: "hidden", Page: r.boot, Hidden: true, MinWidth: 300, MinHeight: 200,
		Place: &Geometry{X: 40, Y: 50, Width: 640, Height: 480},
		Moved: func(g Geometry) { places <- g }, CloseRequested: func() bool { asked <- true; return true }})
	select {
	case g := <-places:
		t.Errorf("a hidden window is at %+v", g)
	case <-time.After(300 * time.Millisecond):
	}
	w.Show()
	for timeout := time.After(10 * time.Second); ; {
		select {
		case g := <-places:
			if g.Width != 640 || g.Height != 480 {
				continue // on its way
			}
		case <-timeout:
			t.Fatal("the window didn't come up in its size")
		}
		break
	}
	hide := make(chan bool, 1)
	Do(func() { hide <- closing(w.id) })
	if !<-hide || !<-asked {
		t.Error("the close button wasn't asked about")
	}
	w.Hide()
	w.Show()
	done := make(chan bool, 1)
	Do(func() { done <- find(w.id) != nil })
	if !<-done {
		t.Error("hiding ended the window")
	}
}
