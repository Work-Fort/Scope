// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

// standInEnv makes the test program the browser: it answers every command with
// what it was started with, and ends with its input.
const standInEnv = "BROWSERBRIDGE_STAND_IN"

func standInBrowser() {
	p := newPipes(os.NewFile(3, "in"), os.NewFile(4, "out"))
	_, lockErr := os.NewFile(5, "lock").Stat()
	for {
		b, err := p.Receive()
		if err != nil {
			if os.Getenv(standInEnv) == "stubborn" {
				time.Sleep(time.Minute)
			}
			os.Exit(0)
		}
		var m cdpMessage
		_ = json.Unmarshal(b, &m)
		m.Result, _ = json.Marshal(map[string]any{"args": os.Args[1:], "lock": lockErr == nil, "dir": m.Params})
		m.Method, m.Params = "", nil
		b, _ = json.Marshal(m)
		_ = p.Send(b)
	}
}

func needsPipes(t *testing.T) {
	t.Helper()
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		t.Skip("there is no launcher for this system yet")
	}
}

func standIn(t *testing.T, how string) Launcher {
	t.Helper()
	needsPipes(t)
	return Launcher{Binary: os.Args[0], Dir: filepath.Join(t.TempDir(), "sessions"), Env: append(os.Environ(), standInEnv+"="+how)}
}

func sessions(t *testing.T, l Launcher) (out []string) {
	t.Helper()
	entries, err := os.ReadDir(l.Dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if e.IsDir() {
			out = append(out, filepath.Join(l.Dir, e.Name()))
		}
	}
	return out
}

func TestLaunch(t *testing.T) {
	l := standIn(t, "yes")
	b, err := l.Launch(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	other, err := l.Launch(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if b.Profile == other.Profile {
		t.Error("two browsers have one profile")
	}
	for dir := b.Profile; dir != filepath.Dir(l.Dir); dir = filepath.Dir(dir) {
		if st, err := os.Stat(dir); err != nil || st.Mode().Perm() != 0o700 {
			t.Errorf("%s: %v, %v; want 0700", dir, st, err)
		}
	}
	c := newCDP(b.transport, func(string, string, json.RawMessage) {})
	var got struct {
		Args []string
		Lock bool
	}
	if err := c.invoke(t.Context(), "", "x", nil, &got); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"--user-data-dir=" + b.Profile, "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check", "--disable-sync"} {
		if !slices.Contains(got.Args, want) {
			t.Errorf("%s is missing in %q", want, got.Args)
		}
	}
	if strings.Contains(strings.Join(got.Args, " "), "remote-debugging-port") || !got.Lock {
		t.Errorf("args %q, lock %v", got.Args, got.Lock)
	}
	if err := b.Close(); err != nil {
		t.Error(err)
	}
	if left := sessions(t, l); len(left) != 1 || left[0] != filepath.Dir(other.Profile) {
		t.Errorf("after closing one: %q", left)
	}
}

func TestCloseKillsABrowserThatStays(t *testing.T) {
	l := standIn(t, "stubborn")
	b, err := l.Launch(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if err := b.Close(); err != nil {
		t.Error(err)
	}
	if left := sessions(t, l); len(left) != 0 {
		t.Errorf("left: %q", left)
	}
}

func TestSweep(t *testing.T) {
	l := standIn(t, "yes")
	b, err := l.Launch(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer b.Close()
	// From a crash: with a lock that nobody holds and a PID that lives, and before
	// there was a lock at all.
	for i, name := range []string{"session-a", "session-b"} {
		if err := os.MkdirAll(filepath.Join(l.Dir, name, "profile"), 0o700); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			if err := os.WriteFile(filepath.Join(l.Dir, name, ownerLock), []byte("1\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := os.Mkdir(filepath.Join(l.Dir, "not-ours"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := l.Sweep(); err != nil {
		t.Fatal(err)
	}
	if left := sessions(t, l); !slices.Equal(left, []string{filepath.Join(l.Dir, "not-ours"), filepath.Dir(b.Profile)}) {
		t.Errorf("left: %q", left)
	}
	if err := os.Chmod(l.Dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := l.Sweep(); err == nil {
		t.Error("used a directory that others can read")
	}
}

func TestNoBrowser(t *testing.T) {
	l := standIn(t, "yes")
	l.Binary = filepath.Join(t.TempDir(), "missing")
	if _, err := l.Launch(t.Context()); err == nil {
		t.Error("started nothing")
	}
	if left := sessions(t, l); len(left) != 0 {
		t.Errorf("left: %q", left)
	}
}
