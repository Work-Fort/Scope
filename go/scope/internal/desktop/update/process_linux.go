// SPDX-License-Identifier: Apache-2.0

package update

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"

	"golang.org/x/sys/unix"
)

// runningFile is the running program itself, also when it was replaced already.
func runningFile(string) string { return "/proc/self/exe" }

func replaceProcess(cmd *exec.Cmd) error { return unix.Exec(cmd.Path, cmd.Args, cmd.Env) }

// reapInherited waits for the WebKit processes of the program that became this one
// (replaceProcess); they would stay as zombies otherwise.
func reapInherited() {
	for _, child := range childrenOf(os.Getpid()) {
		go func() {
			for {
				if _, err := unix.Wait4(child, nil, 0, nil); !errors.Is(err, unix.EINTR) {
					return
				}
			}
		}()
	}
}

// childrenOf reads every /proc/<pid>/stat, as some kernels have no list of children.
func childrenOf(parent int) []int {
	stats, _ := filepath.Glob("/proc/[0-9]*/stat")
	var children []int
	for _, path := range stats {
		data, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		// "<pid> (<name>) <state> <parent> …"; the name may contain ")".
		rest := bytes.Fields(data[bytes.LastIndexByte(data, ')')+1:])
		if len(rest) < 2 || string(rest[1]) != strconv.Itoa(parent) {
			continue
		}
		if pid, err := strconv.Atoi(filepath.Base(filepath.Dir(path))); err == nil {
			children = append(children, pid)
		}
	}
	return children
}
