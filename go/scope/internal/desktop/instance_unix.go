// SPDX-License-Identifier: Apache-2.0

//go:build linux || darwin

package desktop

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

const (
	instanceLock   = "workfort-instance.lock"
	instanceSocket = "workfort-instance.sock"
)

// InstanceDir is where the starts of WorkFort meet: the session's private
// directory, or the config directory where there is none.
func InstanceDir(configDir string) string {
	if dir := os.Getenv("XDG_RUNTIME_DIR"); filepath.IsAbs(dir) {
		return dir
	}
	return configDir
}

// claim takes a lock, which ends with the process, and then the socket: one that
// a crash left behind is nobody's.
func claim(dir string) (*Instance, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	lock, err := os.OpenFile(filepath.Join(dir, instanceLock), os.O_RDWR|os.O_CREATE|unix.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, err
	}
	if err := unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		lock.Close()
		if errors.Is(err, unix.EWOULDBLOCK) {
			return nil, errClaimed
		}
		return nil, fmt.Errorf("lock %s: %w", instanceLock, err)
	}
	path := filepath.Join(dir, instanceSocket)
	os.Remove(path)
	l, err := net.Listen("unix", path)
	if err == nil {
		// Until then the directory and sameUser keep others out.
		if err = os.Chmod(path, 0o600); err != nil {
			l.Close()
		}
	}
	if err != nil {
		lock.Close()
		return nil, err
	}
	return &Instance{listener: l, release: func() { lock.Close() }}, nil
}

func dialInstance(dir string) (net.Conn, error) {
	conn, err := net.DialTimeout("unix", filepath.Join(dir, instanceSocket), handoverTimeout)
	if err != nil {
		return nil, err
	}
	if !sameUser(conn) {
		conn.Close()
		return nil, errStranger
	}
	return conn, nil
}

func sameUser(conn net.Conn) bool {
	raw, err := conn.(*net.UnixConn).SyscallConn()
	if err != nil {
		return false
	}
	uid, uidErr := uint32(0), error(nil)
	if err := raw.Control(func(fd uintptr) { uid, uidErr = peerUID(int(fd)) }); err != nil || uidErr != nil {
		return false
	}
	return uid == uint32(os.Getuid())
}

func closedPipe(error) bool { return false }
