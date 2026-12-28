// SPDX-License-Identifier: Apache-2.0

//go:build desktop && linux

package webview

import (
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"testing/fstest"
	"time"
)

// Until the Tauri app goes, the guard has two copies, and mise run test-atk-guard
// tests that one.
func TestTheATKGuardIsTauris(t *testing.T) {
	for ours, theirs := range map[string]string{"atk_guard_linux.c": "atk_key_listener_guard.c", "atk_key_listener_guard.h": "atk_key_listener_guard.h"} {
		got, err := os.ReadFile(ours)
		if err != nil {
			t.Fatal(err)
		}
		want, err := os.ReadFile("../../../../src-tauri/csrc/" + theirs)
		if os.IsNotExist(err) {
			t.Skip("the Tauri app is gone")
		}
		if strings.TrimPrefix(string(got), "//go:build desktop\n\n") != string(want) {
			t.Errorf("%s isn't %s", ours, theirs)
		}
	}
}

func TestVideoEnv(t *testing.T) {
	env := func(pairs ...string) map[string]string {
		return videoEnv(func(name string) (string, bool) {
			for i := 0; i < len(pairs); i += 2 {
				if pairs[i] == name {
					return pairs[i+1], true
				}
			}
			return "", false
		})
	}
	all := env()
	if len(all) != 3 || all["WEBKIT_GST_DMABUF_SINK_DISABLED"] != "1" || all["WEBKIT_GST_DISABLE_GL_SINK"] != "1" {
		t.Error(all)
	}
	ranks, seen := strings.Split(all["GST_PLUGIN_FEATURE_RANK"], ","), map[string]bool{}
	for _, r := range ranks {
		name, rank, _ := strings.Cut(r, ":")
		if rank != "0" || seen[name] || strings.HasPrefix(name, "avdec") {
			t.Errorf("%q", r)
		}
		seen[name] = true
	}
	for _, family := range []string{"va", "vaapi", "nv", "nvautogpu", "v4l2", "v4l2sl"} {
		for _, codec := range []string{"h264", "h265", "vp8", "vp9", "av1"} {
			if !seen[family+codec+"dec"] {
				t.Errorf("%s%sdec is still used", family, codec)
			}
		}
	}
	for name := range all {
		for _, v := range []string{"", "0", "x"} {
			if got := env(name, v); len(got) != 2 || got[name] != "" {
				t.Errorf("%s=%q was replaced: %v", name, v, got)
			}
		}
	}
	for v, want := range map[string]int{"1": 0, " TRUE ": 0, "yes": 0, "on": 0, "0": 3, "": 3, "no": 3} {
		if got := env(hardwareVideo, v); len(got) != want {
			t.Errorf("%q: %v", v, got)
		}
	}
}

// The names are WebKit's own: one that it renamed would do nothing.
func TestWebKitReadsTheVideoVariables(t *testing.T) {
	dir, err := exec.Command("pkg-config", "--variable=libdir", "webkit2gtk-4.1").Output()
	if err != nil {
		t.Skip(err)
	}
	lib, err := os.ReadFile(filepath.Join(strings.TrimSpace(string(dir)), "libwebkit2gtk-4.1.so.0"))
	if err != nil {
		t.Skip(err)
	}
	for _, name := range []string{"WEBKIT_GST_DMABUF_SINK_DISABLED", "WEBKIT_GST_DISABLE_GL_SINK"} {
		if !strings.Contains(string(lib), name+"\x00") {
			t.Errorf("WebKit doesn't know %s", name)
		}
	}
}

func TestReloadsAreLimited(t *testing.T) {
	var r reloads
	start := time.Now()
	for _, x := range []struct {
		at   int
		why  ending
		want recovery
	}{
		{0, crashed, load}, {1, endedByUs, leave}, {10, outOfMemory, load}, {20, crashed, load}, {59, crashed, giveUp},
		{60, crashed, load}, {61, crashed, giveUp}, {62, ending(9), leave}, {200, crashed, load}, {200, crashed, load}, {200, crashed, load}, {200, crashed, giveUp},
	} {
		if got := r.after(x.why, start.Add(time.Duration(x.at)*time.Second)); got != x.want {
			t.Errorf("at %d s, %v: %v, want %v", x.at, x.why, got, x.want)
		}
	}
}

func TestJournal(t *testing.T) {
	socket := filepath.Join(t.TempDir(), "s")
	l, err := net.ListenUnixgram("unixgram", &net.UnixAddr{Name: socket, Net: "unixgram"})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	if err := journal(socket, "it crashed"); err != nil {
		t.Fatal(err)
	}
	b := make([]byte, 256)
	n, _ := l.Read(b)
	if got := string(b[:n]); got != "PRIORITY=3\nSYSLOG_IDENTIFIER=workfort\nMESSAGE=it crashed\n" {
		t.Errorf("%q", got)
	}
	if journal(socket+"x", "") == nil {
		t.Error("no error without a journal")
	}
}

// webProcesses are ours that live. WebKit may keep one ready that has no page yet.
func webProcesses() (pids []string) {
	all, _ := filepath.Glob("/proc/[0-9]*")
	for _, dir := range all {
		if pid := filepath.Base(dir); status(pid, "Name") == "WebKitWebProces" && ours(pid) && !strings.HasPrefix(status(pid, "State"), "Z") {
			pids = append(pids, pid)
		}
	}
	return pids
}

// A page whose process was killed is back in a new one, signed in as before.
func TestACrashedPageComesBack(t *testing.T) {
	r := openApproval(t) // a page that reports
	for _, pid := range webProcesses() {
		n, _ := strconv.Atoi(pid)
		if err := syscall.Kill(n, syscall.SIGKILL); err != nil {
			t.Fatal(err)
		}
	}
	r.loaded(t)
	if got := r.ask(t, r.window, "return 1+1"); got != "2" {
		t.Error(got)
	}
	// The tray's entry starts a new process too, also when the page hangs.
	r.window.eval("for (;;);")
	r.window.Reload()
	r.loaded(t)
}

func TestExtensionsAreWritten(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "a", "b")
	from := fstest.MapFS{"x.so": {Data: []byte("new")}, "readme": {Data: []byte("no")}}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"x.so", "old.so"} {
		os.WriteFile(filepath.Join(dir, name), []byte("old"), 0o600)
	}
	for range 2 {
		if err := writeExtensions(dir, from); err != nil {
			t.Fatal(err)
		}
	}
	names, _ := filepath.Glob(dir + "/*")
	data, _ := os.ReadFile(filepath.Join(dir, "x.so"))
	info, _ := os.Stat(dir)
	if len(names) != 1 || string(data) != "new" || info.Mode().Perm() != 0o700 {
		t.Error(names, string(data), info.Mode())
	}
	link := filepath.Join(t.TempDir(), "link")
	os.Symlink(dir, link)
	if writeExtensions(link, from) == nil || writeExtensions(dir, fstest.MapFS{}) == nil {
		t.Error("taken")
	}
}

// A release build's web processes have no session bus to own a media player's name on.
func TestExtensionsAreLoaded(t *testing.T) {
	if builtExtensions == nil {
		t.Skip("built without embed_web")
	}
	openApproval(t)
	pids := webProcesses()
	if len(pids) == 0 {
		t.Fatal("no web process")
	}
	for _, pid := range pids {
		maps, err := os.ReadFile("/proc/" + pid + "/maps")
		if err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"no_mpris.so", "crash_report.so"} {
			if !strings.Contains(string(maps), name) {
				t.Errorf("%s isn't in web process %s", name, pid)
			}
		}
	}
}
