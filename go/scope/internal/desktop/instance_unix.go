// SPDX-License-Identifier: Apache-2.0

//go:build linux || darwin

package desktop

import (
	"crypto/sha256"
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
	shortSocket    = "sock" // instanceSocket in a directory of its own
)

// InstanceDir is where the starts of WorkFort meet: the session's private
// directory, or the config directory where there is none.
func InstanceDir(configDir string) string {
	if dir := os.Getenv("XDG_RUNTIME_DIR"); filepath.IsAbs(dir) {
		return dir
	}
	return configDir
}

// maxSocketPath is the longest path of a socket: 103 bytes on macOS, 107 on Linux.
const maxSocketPath = len(unix.RawSockaddrUnix{}.Path) - 1

// socketPath is where the WorkFort of dir listens: in dir, or, when that path is
// too long for a socket, in a directory of its own in /tmp, which short names.
// Not $TMPDIR: that can differ between two starts. The lock is always in dir, so
// nothing that cleans up /tmp lets a second WorkFort start.
func socketPath(dir string) (path, short string) {
	return privatePath(dir, instanceSocket, shortSocket)
}

func privatePath(dir, name, shortName string) (path, short string) {
	if path = filepath.Join(dir, name); len(path) <= maxSocketPath {
		return path, ""
	}
	sum := sha256.Sum256([]byte(filepath.Clean(dir)))
	short = fmt.Sprintf("/tmp/workfort-%d-%x", os.Getuid(), sum[:8])
	return filepath.Join(short, shortName), short
}

// channelPath is the socket of one of the instance's channels.
func channelPath(dir, channel string) (path, short string) {
	return privatePath(dir, "workfort-"+channel+".sock", channel+".sock")
}

// makePrivate makes dir, or takes the one a crash left behind. Everyone can write
// to /tmp, so it must be a real directory of this user that is closed to others.
func makePrivate(dir string) error {
	if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	var st unix.Stat_t
	if err := unix.Lstat(dir, &st); err != nil {
		return err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFDIR || st.Uid != uint32(os.Getuid()) || st.Mode&0o077 != 0 {
		return fmt.Errorf("%s is not a private directory of this user", dir)
	}
	return nil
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
	path, short := socketPath(dir)
	l, err := listenPrivate(path, short)
	if err != nil {
		lock.Close()
		return nil, err
	}
	return &Instance{dir: dir, listener: l, release: func() {
		if short != "" {
			os.Remove(short) // before the lock ends: the next one makes it again
		}
		lock.Close()
	}}, nil
}

// listenPrivate is for who has the lock: a socket that is there already is nobody's.
func listenPrivate(path, short string) (net.Listener, error) {
	if short != "" {
		if err := makePrivate(short); err != nil {
			return nil, err
		}
	}
	os.Remove(path)
	l, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	// Until then the directory and sameUser keep others out.
	if err := os.Chmod(path, 0o600); err != nil {
		l.Close()
		return nil, err
	}
	return l, nil
}

func listenChannel(dir, channel string) (net.Listener, error) {
	return listenPrivate(channelPath(dir, channel))
}

func dialInstance(dir string) (net.Conn, error) {
	path, _ := socketPath(dir)
	return dialPrivate(path)
}

func dialChannel(dir, channel string) (net.Conn, error) {
	path, _ := channelPath(dir, channel)
	return dialPrivate(path)
}

func dialPrivate(path string) (net.Conn, error) {
	conn, err := net.DialTimeout("unix", path, handoverTimeout)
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
