// SPDX-License-Identifier: Apache-2.0

package tauri

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

const (
	timeout  = 5 * time.Second
	maxStart = 64 << 10
)

// claim takes a socket in /tmp. A start writes its folder, two zero bytes and its
// arguments with a zero byte between them.
func claim(id string, second func([]string)) (func(), error) {
	path := "/tmp/" + strings.NewReplacer(".", "_", "-", "_").Replace(id) + "_si.sock"
	conn, err := net.DialTimeout("unix", path, timeout)
	if err == nil {
		defer conn.Close()
		if !sameUser(conn) {
			return nil, errors.New("the Tauri app's socket belongs to another user")
		}
		conn.SetDeadline(time.Now().Add(timeout))
		if _, err := io.WriteString(conn, workingDir()+"\x00\x00"+strings.Join(os.Args, "\x00")); err != nil {
			return nil, fmt.Errorf("the Tauri app doesn't answer: %w", err)
		}
		return nil, ErrRunning
	}
	if !errors.Is(err, unix.ENOENT) && !errors.Is(err, unix.ECONNREFUSED) {
		return nil, err
	}
	os.Remove(path) // a crash left it behind
	l, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	os.Chmod(path, 0o600) // sameUser keeps others out until then
	go func() {
		for {
			conn, err := l.Accept()
			if errors.Is(err, net.ErrClosed) {
				return
			}
			if err != nil {
				time.Sleep(100 * time.Millisecond)
				continue
			}
			go func() {
				defer conn.Close()
				conn.SetDeadline(time.Now().Add(timeout))
				data, err := io.ReadAll(io.LimitReader(conn, maxStart))
				_, args, ok := strings.Cut(string(data), "\x00\x00")
				if err == nil && ok && sameUser(conn) {
					second(strings.Split(args, "\x00"))
				}
			}()
		}
	}()
	return func() { l.Close() }, nil // which removes the socket
}

func sameUser(conn net.Conn) bool {
	raw, err := conn.(*net.UnixConn).SyscallConn()
	if err != nil {
		return false
	}
	ok := false
	err = raw.Control(func(fd uintptr) {
		c, err := unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
		ok = err == nil && c.Uid == uint32(os.Getuid())
	})
	return err == nil && ok
}
