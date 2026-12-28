// SPDX-License-Identifier: Apache-2.0

//go:build linux || darwin

package desktop

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestASecondStartHandsOverItsArguments(t *testing.T) {
	dir := t.TempDir()
	// A crash left its socket behind.
	os.WriteFile(filepath.Join(dir, instanceSocket), nil, 0o600)
	got := make(chan []string, 1)
	first, err := Acquire(dir, nil, func(args []string) { got <- args })
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	if info, err := os.Stat(filepath.Join(dir, instanceSocket)); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatal(info.Mode(), err)
	}

	// Neither of these is a start.
	for _, junk := range []string{"junk\n", strings.Repeat("x", maxHandover+1)} {
		conn, err := net.Dial("unix", filepath.Join(dir, instanceSocket))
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
