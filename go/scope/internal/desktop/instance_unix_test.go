// SPDX-License-Identifier: Apache-2.0

//go:build linux || darwin

package desktop

import (
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

// shortDir is a directory whose paths fit a socket. t.TempDir's don't on macOS.
func shortDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "wf")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return dir
}

func TestASecondStartHandsOverItsArguments(t *testing.T) {
	t.Run("in its directory", func(t *testing.T) {
		dir := shortDir(t)
		if path, short := socketPath(dir); path != filepath.Join(dir, instanceSocket) || short != "" {
			t.Fatal(path, short)
		}
		testHandover(t, dir)
	})
	t.Run("with a path too long for a socket", func(t *testing.T) {
		dir := filepath.Join(t.TempDir(), strings.Repeat("long", 30))
		path, short := socketPath(dir)
		if short == "" || len(path) > maxSocketPath {
			t.Fatal(path, short)
		}
		if other, _ := socketPath(dir + "er"); other == path {
			t.Fatal("two config directories share a socket")
		}
		if err := os.Mkdir(short, 0o700); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { os.RemoveAll(short) })
		testHandover(t, dir)
		if _, err := os.Lstat(short); !errors.Is(err, os.ErrNotExist) {
			t.Error("left behind:", short, err)
		}
	})
}

func TestTheShortDirectoryMustBePrivate(t *testing.T) {
	dir := filepath.Join(t.TempDir(), strings.Repeat("long", 30))
	_, short := socketPath(dir)
	t.Cleanup(func() { os.RemoveAll(short) })
	for name, plant := range map[string]func() error{
		"open to others": func() error { return errors.Join(os.Mkdir(short, 0o700), os.Chmod(short, 0o777)) },
		"a link":         func() error { return os.Symlink(t.TempDir(), short) },
		"a file":         func() error { return os.WriteFile(short, nil, 0o600) },
	} {
		if err := plant(); err != nil {
			t.Fatal(name, err)
		}
		if i, err := Acquire(dir, nil, func([]string) {}); err == nil {
			i.Close()
			t.Error("taken:", name)
		}
		os.RemoveAll(short)
	}
	// The refusals gave the lock back.
	i, err := Acquire(dir, nil, func([]string) {})
	if err != nil {
		t.Fatal(err)
	}
	i.Close()
}

func testHandover(t *testing.T, dir string) {
	socket, _ := socketPath(dir)
	// A crash left its socket behind.
	os.WriteFile(socket, nil, 0o600)
	got := make(chan []string, 1)
	first, err := Acquire(dir, nil, func(args []string) { got <- args })
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	if info, err := os.Stat(socket); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatal(info, err)
	}

	// Neither of these is a start.
	for _, junk := range []string{"junk\n", strings.Repeat("x", maxHandover+1)} {
		conn, err := net.Dial("unix", socket)
		if err != nil {
			t.Fatal(err)
		}
		conn.Write([]byte(junk))
		if n, _ := conn.Read(make([]byte, 8)); n != 0 {
			t.Error("junk was answered")
		}
		conn.Close()
	}

	args := []string{"--background", "a b\nc"}
	if _, err := Acquire(dir, args, nil); !errors.Is(err, ErrRunning) {
		t.Fatal(err)
	}
	if g := <-got; !slices.Equal(g, args) {
		t.Fatalf("%q", g)
	}

	first.Close()
	next, err := Acquire(dir, nil, func([]string) {})
	if err != nil {
		t.Fatal("after the first ended:", err)
	}
	next.Close()
}

func TestAChannelIsPrivateToTheUser(t *testing.T) {
	long := filepath.Join(t.TempDir(), strings.Repeat("long", 30))
	_, short := socketPath(long)
	t.Cleanup(func() { os.RemoveAll(short) })
	for _, dir := range []string{shortDir(t), long} {
		if conn, err := Dial(dir, "browser"); err == nil {
			conn.Close()
			t.Fatal("connected to nothing")
		}
		i, err := Acquire(dir, nil, func([]string) {})
		if err != nil {
			t.Fatal(err)
		}
		path, _ := channelPath(dir, "browser")
		os.WriteFile(path, nil, 0o600) // a crash left it behind
		l, err := i.Listen("browser")
		if err != nil {
			t.Fatal(err)
		}
		if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 || info.Mode()&os.ModeSocket == 0 {
			t.Error(info, err)
		}
		go func() {
			if conn, err := l.Accept(); err == nil {
				conn.Write([]byte("hi"))
				conn.Close()
			}
		}()
		conn, err := Dial(dir, "browser")
		if err != nil {
			t.Fatal(err)
		}
		if got, err := io.ReadAll(conn); err != nil || string(got) != "hi" {
			t.Errorf("%q %v", got, err)
		}
		conn.Close()
		l.Close()
		if _, err := l.Accept(); !errors.Is(err, net.ErrClosed) {
			t.Error("after the end:", err)
		}
		i.Close()
		if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
			t.Error("left behind:", path)
		}
	}
	if _, err := os.Lstat(short); !errors.Is(err, os.ErrNotExist) {
		t.Error("left behind:", short)
	}
}
