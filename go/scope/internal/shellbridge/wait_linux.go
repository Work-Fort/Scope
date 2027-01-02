// SPDX-License-Identifier: Apache-2.0

package shellbridge

import "golang.org/x/sys/unix"

// waitExit waits for the end of a child without reaping it: its ID stays taken.
func waitExit(pid int) {
	for unix.Waitid(unix.P_PID, pid, nil, unix.WEXITED|unix.WNOWAIT, nil) == unix.EINTR {
	}
}
