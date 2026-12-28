// SPDX-License-Identifier: Apache-2.0

//go:build !linux

package update

import "os/exec"

func runningFile(path string) string { return path }

func reapInherited() {}

func replaceProcess(cmd *exec.Cmd) error {
	if err := cmd.Start(); err != nil {
		return err
	}
	return cmd.Process.Release()
}
