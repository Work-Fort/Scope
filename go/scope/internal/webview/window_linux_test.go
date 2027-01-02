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

	"github.com/Work-Fort/Scope/go/scope/internal/webview/webviewtest"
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
	// The windows of the tests before this one are closed, but their processes end later.
	for deadline := time.Now().Add(10 * time.Second); len(webProcesses()) > 0; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("web processes %v of earlier tests still run", webProcesses())
		}
	}
	home := t.TempDir()
	secret := filepath.Join(home, "secret")
	if err := os.WriteFile(secret, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	launch(t, filepath.Join(home, "scope.db"), nil)
	// A process that ends loses its namespaces and its root before it is gone or a
	// zombie. So look again: only one that lives on without a sandbox is a failure.
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		found := 0
		var problems []string
		for _, pid := range webProcesses() {
			if _, err := os.Stat("/proc/" + pid + "/root" + secret); err == nil {
				t.Fatalf("process %s sees the user's files", pid) // no process may, at any time
			}
			if p := unsandboxed(pid); len(p) > 0 {
				problems = append(problems, p...)
			} else {
				found++
			}
		}
		if found > 0 && len(problems) == 0 {
			return
		}
		if time.Now().After(deadline) {
			for _, p := range problems {
				t.Error(p)
			}
			if found == 0 {
				t.Error("no web process found in a sandbox")
			}
			return
		}
	}
}

// unsandboxed is what process pid lacks of WebKit's sandbox, or what can't be read.
func unsandboxed(pid string) (problems []string) {
	problem := func(format string, args ...any) {
		problems = append(problems, fmt.Sprintf("process %s: ", pid)+fmt.Sprintf(format, args...))
	}
	if n := len(strings.Fields(status(pid, "NSpid"))); n < 2 {
		problem("no PID namespace of its own")
	}
	if got := status(pid, "Seccomp"); got != "2" {
		problem("Seccomp %q, want 2 (a filter)", got)
	}
	if got := status(pid, "NoNewPrivs"); got != "1" {
		problem("NoNewPrivs %q, want 1: it can gain privileges", got)
	}
	for _, ns := range []string{"user", "mnt", "pid"} {
		mine, _ := os.Readlink("/proc/self/ns/" + ns)
		its, err := os.Readlink("/proc/" + pid + "/ns/" + ns)
		if err != nil || its == mine {
			problem("%s namespace %q (%v), ours is %q", ns, its, err, mine)
		}
	}
	// Last: that its root can be read shows that the look for the user's files meant something.
	if _, err := os.Stat("/proc/" + pid + "/root/usr"); err != nil {
		problem("can't look into it: %v", err)
	}
	return problems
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

// A pinch doesn't magnify the page, whose viewport settings mean nothing to WebKitGTK,
// and doesn't end in a click.
func TestAPinchDoesNotMagnifyThePage(t *testing.T) {
	r := openApproval(t)
	r.ask(t, r.window, "window.clicks = 0; addEventListener('click', () => clicks++)")
	touch := func(step, finger int, x float64) {
		done := make(chan bool)
		Do(func() { webviewtest.Touch(r.window.handle(), step, finger, x, 20); close(done) })
		<-done
		time.Sleep(20 * time.Millisecond) // WebKit measures the page before it magnifies
	}
	touch(webviewtest.Down, 1, 100)
	touch(webviewtest.Down, 2, 140)
	for x := 145.0; x <= 300; x += 5 {
		touch(webviewtest.Move, 2, x)
	}
	touch(webviewtest.Up, 2, 300)
	touch(webviewtest.Up, 1, 100)
	time.Sleep(300 * time.Millisecond)
	if got := r.ask(t, r.window, "return visualViewport.scale"); got != "1" {
		t.Errorf("the page is magnified %s times", got)
	}
	if got := r.ask(t, r.window, "return clicks"); got != "0" {
		t.Errorf("the pinch made %s clicks", got)
	}
}

// WebKitGTK has no zoom of its own for Ctrl and the wheel: the page gets the events, and
// can keep them from scrolling it. The shell steps its text size with them (text-zoom.ts).
func TestCtrlAndTheWheelAreThePages(t *testing.T) {
	r := openApproval(t)
	r.ask(t, r.window, "window.turned = 0; addEventListener('wheel', e => { if (e.ctrlKey) { e.preventDefault(); turned++ } }, {passive: false});"+
		"document.body.style.cssText = 'width: 3000px; height: 3000px'")
	turn := func(dx, dy float64, ctrl bool, until string) string {
		t.Helper()
		for range 5 {
			onMain(t, func() { webviewtest.Scroll(r.window.handle(), 100, 100, dx, dy, ctrl) })
			time.Sleep(30 * time.Millisecond)
		}
		return r.ask(t, r.window, "for (let i = 0; i < 100 && !("+until+"); i++) await new Promise(r => setTimeout(r, 20));"+
			"await new Promise(r => setTimeout(r, 200)); return [scrollX > 0, scrollY > 0, visualViewport.scale].join(' ')")
	}
	for _, d := range []float64{1, -1} {
		if got := turn(0, d, true, "turned > 0"); got != "false false 1" {
			t.Errorf("Ctrl and the wheel: %s", got)
		}
	}
	zoom := 0.0
	onMain(t, func() { zoom = webviewtest.Zoom(r.window.handle()) })
	if zoom != 1 {
		t.Errorf("WebKit magnifies the page %v times", zoom)
	}
	// Scrolling to both sides goes on working after it.
	if got := turn(1, 0, false, "scrollX > 0"); got != "true false 1" {
		t.Errorf("to the right: %s", got)
	}
	if got := turn(-1, 0, false, "scrollX === 0"); got != "false false 1" {
		t.Errorf("back: %s", got)
	}
}
