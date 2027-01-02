// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"bytes"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"testing"
	"time"
)

// crashEnv is the log directory of a test program that is to crash.
const crashEnv = "SCOPE_TEST_CRASH_LOGS"

type crashWindow struct{ title string }

//go:noinline
func (w *crashWindow) show() string { return w.title }

// showOnLargeStack calls show with plenty of stack left. Windows puts the
// exception of a nil pointer on the goroutine's stack before Go handles it. On a
// new goroutine's 2 KiB it can end below the stack, and Go then stops with
// "exception dispatched below goroutine stack bottom" instead of the panic.
// The 32 KiB frame makes Go grow the stack to 64 KiB, and keeps it from
// shrinking before the crash.
//
//go:noinline
func showOnLargeStack(w *crashWindow) string {
	var room [32 << 10]byte
	for i := range room {
		room[i] = byte(i)
	}
	title := w.show()
	runtime.KeepAlive(&room)
	return title
}

//go:noinline
func bystander(ready chan<- struct{}) {
	close(ready)
	select {}
}

// TestCrashingChild is the program that TestCrashesAreLogged starts.
func TestCrashingChild(t *testing.T) {
	dir := os.Getenv(crashEnv)
	if dir == "" {
		t.Skip("only for TestCrashesAreLogged")
	}
	if _, err := LogCrashes(dir, "1.2.3"); err != nil {
		t.Fatal(err)
	}
	ready := make(chan struct{})
	go bystander(ready)
	<-ready
	go func() {
		var w *crashWindow
		fmt.Println(showOnLargeStack(w))
	}()
	select {}
}

func crash(t *testing.T, dir string) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestCrashingChild$", "-test.timeout=30s")
	// The app's own setting must show all goroutines, without the environment's.
	cmd.Env = append(os.Environ(), crashEnv+"="+dir, "GOTRACEBACK=")
	if out, err := cmd.CombinedOutput(); err == nil || !bytes.Contains(out, []byte("nil pointer dereference")) {
		t.Fatalf("the program did not crash as it should: %v\n%s", err, out)
	}
}

func crashFiles(t *testing.T, dir string) []string {
	t.Helper()
	old, err := filepath.Glob(filepath.Join(dir, crashStem+"_*.log"))
	if err != nil {
		t.Fatal(err)
	}
	return old
}

func TestCrashesAreLogged(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "logs")
	path := filepath.Join(dir, crashStem+".log")
	crash(t, dir)
	first, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"WorkFort 1.2.3, process ", ", started 2", "nil pointer dereference", "(*crashWindow).show", "desktop.bystander"} {
		if !strings.Contains(string(first), want) {
			t.Errorf("no %q in\n%s", want, first)
		}
	}
	if runtime.GOOS != "windows" {
		for name, want := range map[string]os.FileMode{path: 0o600, dir: 0o700} {
			if info, err := os.Stat(name); err != nil || info.Mode().Perm() != want {
				t.Errorf("%s: %v %v, want %v", name, info.Mode(), err, want)
			}
		}
	}

	// The next start keeps it, under the time of the crash.
	at := time.Now().Add(-time.Hour).Truncate(time.Second)
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
	crash(t, dir)
	moved := filepath.Join(dir, crashStem+"_"+at.Format("2006-01-02_15-04-05")+".log")
	if data, err := os.ReadFile(moved); err != nil || !bytes.Equal(data, first) {
		t.Errorf("%v\n%s", err, data)
	}
	if data, _ := os.ReadFile(path); bytes.Count(data, []byte("WorkFort 1.2.3")) != 1 || !bytes.Contains(data, []byte("nil pointer")) {
		t.Errorf("%s", data)
	}
}

func TestCrashLogRotates(t *testing.T) {
	dir := t.TempDir()
	// After TempDir, so it runs first: Windows can't remove an open file.
	t.Cleanup(func() { debug.SetCrashOutput(nil, debug.CrashOptions{}) })
	path := filepath.Join(dir, crashStem+".log")
	other := filepath.Join(dir, logStem+"_2020-01-01_00-00-00.log")
	if err := os.WriteFile(other, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	// Starts without a crash leave one file.
	for range 3 {
		if last, err := LogCrashes(dir, "dev"); last != nil || err != nil {
			t.Fatal(last, err)
		}
	}
	if data, _ := os.ReadFile(path); bytes.Count(data, []byte("\n")) != 1 || len(crashFiles(t, dir)) != 0 {
		t.Errorf("%s%v", data, crashFiles(t, dir))
	}
	start := time.Now().Truncate(time.Second).Add(-time.Hour)
	for i := range keepLogs + 2 {
		at := start.Add(time.Duration(i) * time.Minute)
		if err := os.WriteFile(path, fmt.Appendf(nil, "WorkFort\npanic: %d\n", i), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(path, at, at); err != nil {
			t.Fatal(err)
		}
		last, err := LogCrashes(dir, "dev")
		if err != nil || last == nil || !last.Time.Equal(at) {
			t.Fatal(last, err)
		}
		if data, _ := os.ReadFile(last.Path); !bytes.Contains(data, fmt.Appendf(nil, "panic: %d", i)) {
			t.Errorf("%s: %s", last.Path, data)
		}
	}
	old := crashFiles(t, dir)
	if len(old) != keepLogs {
		t.Fatal(old)
	}
	if data, _ := os.ReadFile(old[0]); !bytes.Contains(data, []byte("panic: 2")) {
		t.Errorf("the oldest is %s", data)
	}
	if !exists(other) {
		t.Error("the other log's file is gone")
	}
	if _, err := LogCrashes(filepath.Join(path, "logs"), "dev"); err == nil {
		t.Error("an unusable directory must be an error")
	}
}
