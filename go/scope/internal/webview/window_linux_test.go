// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package webview

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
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
