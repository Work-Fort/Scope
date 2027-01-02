// SPDX-License-Identifier: Apache-2.0

package shellbridge

import (
	"net"

	"golang.org/x/sys/unix"
)

// peerUID is the account at the other end, as the kernel says: when it connected, or when
// it began to listen.
func peerUID(c *net.UnixConn) (uint32, error) {
	raw, err := c.SyscallConn()
	if err != nil {
		return 0, err
	}
	var cred *unix.Xucred
	var failed error
	if err := raw.Control(func(fd uintptr) { cred, failed = unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED) }); err != nil {
		return 0, err
	}
	if failed != nil {
		return 0, failed
	}
	return cred.Uid, nil
}
