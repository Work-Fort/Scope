// SPDX-License-Identifier: Apache-2.0

package update

import (
	"os"
	"os/exec"
	"slices"
	"strconv"
	"testing"
)

func TestChildrenAreFoundByTheirParent(t *testing.T) {
	child := exec.Command("sleep", "60")
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	pid := child.Process.Pid
	if !slices.Contains(childrenOf(os.Getpid()), pid) || slices.Contains(childrenOf(pid), pid) {
		t.Error("the child is not found")
	}
	child.Process.Kill()
	child.Wait()
	if slices.Contains(childrenOf(os.Getpid()), pid) {
		t.Error("the child is gone")
	}
}

// The new program takes the place, and the process ID, of this one.
func TestRelaunch(t *testing.T) {
	if path := os.Getenv("RELAUNCH_TEST"); path != "" {
		u := New(Options{ConfigDir: t.TempDir(), Launch: &Launch{binary: &binary{path: path}, args: []string{"--background"}}})
		t.Fatal(u.Relaunch())
	}
	b := installed(t)
	program(t, b.path, "#!/bin/sh\necho \"$$ $*\"\n")
	cmd := exec.Command(os.Args[0], "-test.run=^TestRelaunch$")
	cmd.Env = append(os.Environ(), "RELAUNCH_TEST="+b.path)
	out, err := cmd.Output()
	if want := strconv.Itoa(cmd.Process.Pid) + " --background\n"; err != nil || string(out) != want {
		t.Errorf("%q %v, want %q", out, err, want)
	}
}
