// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin)

package webview

import (
	"os/exec"
	"runtime"
)

// browse can't tell whether a browser came up: the address could be in an error
// text of the program, so it isn't passed on.
func browse(address string) error {
	program := "xdg-open"
	if runtime.GOOS == "darwin" {
		program = "/usr/bin/open"
	}
	cmd := exec.Command(program, address)
	if err := cmd.Start(); err != nil {
		return err
	}
	go cmd.Wait()
	return nil
}
