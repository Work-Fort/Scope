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

	"github.com/Work-Fort/Scope/go/scope/internal/webview/webviewtest"
)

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
		pid := filepath.Base(dir)
		if status(pid, "Name") != "WebKitWebProces" || !ours(pid) { // the kernel cuts names
			continue
		}
		if state := status(pid, "State"); state != "" && !strings.HasPrefix(state, "Z") { // neither gone nor a zombie
			pids = append(pids, pid)
		}
	}
	return pids
}

// A page whose process was killed is back in a new one, signed in as before.
func TestACrashedPageComesBack(t *testing.T) {
	r := openApproval(t) // a page that reports
	kill(t)
	r.loaded(t, r.window)
	if got := r.ask(t, r.window, "return 1+1"); got != "2" {
		t.Error(got)
	}
	// The tray's entry starts a new process too, also when the page hangs.
	r.window.eval("for (;;);")
	r.window.Reload()
	r.loaded(t, r.window)
}

func TestRoutesHaveNoSecrets(t *testing.T) {
	for address, want := range map[string]string{
		origin: "", origin + "/": "/",
		origin + "/forts/a/chat?channel=x&token=s#k":                         "/forts/a/chat",
		"http://user:pw@host/x":                                              "/x",
		origin + "/items/wi_4db265dd/01234567-89ab-cdef-0123-456789abcdef/b": "/items/wi_4db265dd/01234567-89ab-cdef-0123-456789abcdef/b",
		origin + "/invite/0123456789abcdef0123456789abcdef":                  "/invite/...",
		origin + "/a%0Ab": "/a%0Ab",
		"about:blank":     "?", "data:text/html,secret": "?", "http://[": "?",
	} {
		if got := route(address); got != want {
			t.Errorf("%q: %q, want %q", address, got, want)
		}
	}
}

// A load that a crash cut off is over, and the next one counts anew.
func TestACrashResetsTheLoad(t *testing.T) {
	l := keepLog(t)
	w := &Window{}
	p := &w.native.page
	w.movedTo(origin + "/a?token=s")
	w.movedTo(origin + "/a?token=t")
	w.loading(loadStarted, 0)
	w.loadFailed("WebKitNetworkError", 7)
	p.reloads.after(crashed, time.Now())
	p.crashed()
	if p.failed || p.again || !p.started.IsZero() || len(p.reloads) != 1 || p.route != "/a" {
		t.Errorf("%+v", p)
	}
	w.movedTo("")              // WebKit forgets the address
	w.loading(loadFinished, 0) // the end of the old load
	p.again = true
	w.loading(loadStarted, 0)
	w.loading(loadFinished, 200)
	if p.again || !p.started.IsZero() {
		t.Errorf("%+v", p)
	}
	w.loading(loadStarted, 0)
	w.loading(loadFinished, 403)
	got := l.String()
	for want, n := range map[string]int{"window shows": 1, "not loaded": 1, "window loaded\"": 1, "after_crash=true": 1, "loaded an error": 1, "status=403": 1, "token": 0, "wf-0123": 0} {
		if strings.Count(got, want) != n {
			t.Errorf("%d times %q in %s, want %d", strings.Count(got, want), want, got, n)
		}
	}
}

// kill ends the processes of all pages, as a crash does.
func kill(t *testing.T) {
	t.Helper()
	for _, pid := range webProcesses() {
		n, _ := strconv.Atoi(pid)
		if err := syscall.Kill(n, syscall.SIGKILL); err != nil {
			t.Fatal(err)
		}
	}
}

// A page that crashed while it asked the user something can ask again when it is back.
func TestACrashTakesItsQuestionsBack(t *testing.T) {
	l := keepLog(t)
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"), nil)
	asking := func(want bool) {
		t.Helper()
		for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
			got := false
			onMain(t, func() { got = webviewtest.Asking() })
			if got == want {
				return
			}
			if time.Now().After(deadline) {
				t.Fatalf("a question on the screen: %v", got)
			}
		}
	}
	before := cameraAnswer
	onMain(t, func() { cameraAnswer = cameraUnasked; webviewtest.PretendDevices(a.window.handle()) })
	defer onMain(t, func() { cameraAnswer = before })
	const ask = "navigator.mediaDevices.getUserMedia({video: true}).catch(() => {}); return 'asked'"
	picks := make(chan int, 2)
	pick := func() { PickFiles("Choose", func(paths []string, err error) { picks <- len(paths) }) }
	for range 2 {
		a.want("the question", ask, "asked")
		asking(true)
		pick()
		onMain(t, func() {})
		if len(picks) != 0 {
			t.Fatal("the dialog didn't stay")
		}
		kill(t)
		a.loaded(t, a.window)
		asking(false)
		select {
		case n := <-picks:
			if n != 0 {
				t.Errorf("%d files", n)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("the files are still being chosen")
		}
		onMain(t, func() {
			if cameraAnswer != cameraUnasked {
				t.Error("the crash answered for the user")
			}
			webviewtest.PretendDevices(a.window.handle())
		})
	}
	a.want("the page is alive", "return 'yes'", "yes")
	if got := l.String(); !strings.Contains(got, "attempt=2 of=3") || !strings.Contains(got, "after_crash=true") {
		t.Error(got)
	}
}

// A page that hangs gives no sign of life, unlike the main thread. One without a process
// does: that is reported already.
func TestPing(t *testing.T) {
	r := openApproval(t)
	ping := func() (sent, answered chan bool) {
		sent, answered = make(chan bool, 1), make(chan bool, 1)
		r.window.Ping(func() { sent <- true }, func() { answered <- true })
		<-sent
		return sent, answered
	}
	soon := func(c chan bool) {
		t.Helper()
		select {
		case <-c:
		case <-time.After(10 * time.Second):
			t.Fatal("no answer")
		}
	}
	_, alive := ping()
	soon(alive)
	r.window.eval("for (;;);")
	_, hangs := ping()
	select {
	case <-hangs:
		t.Error("a page that hangs answered")
	case <-time.After(500 * time.Millisecond):
	}
	onMain(t, func() {})
	kill(t)
	soon(hangs)
	r.loaded(t, r.window)
	_, back := ping()
	soon(back)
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
