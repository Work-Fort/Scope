// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"net"
	"path/filepath"
	"strings"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

// InstanceDir tells apart WorkForts with config directories of their own.
func InstanceDir(configDir string) string { return configDir }

func userSID() (*windows.SID, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, err
	}
	return user.User.Sid, nil
}

func pipeName(dir string, sid *windows.SID) string {
	sum := sha256.Sum256([]byte(strings.ToLower(filepath.Clean(dir))))
	return fmt.Sprintf(`\\.\pipe\workfort-%s-%x`, sid, sum[:8])
}

// claim makes the pipe. Only the first of a name can be made, so it is the lock too.
func claim(dir string) (*Instance, error) {
	sid, err := userSID()
	if err != nil {
		return nil, err
	}
	l, err := listenPrivate(pipeName(dir, sid), sid)
	if errors.Is(err, windows.ERROR_ACCESS_DENIED) || errors.Is(err, windows.ERROR_PIPE_BUSY) {
		return nil, errClaimed
	}
	if err != nil {
		return nil, err
	}
	return &Instance{dir: dir, listener: l, release: func() {}}, nil
}

func listenPrivate(name string, sid *windows.SID) (net.Listener, error) {
	return winio.ListenPipe(name, &winio.PipeConfig{
		// Owned by this user, open to nobody else, and nothing is inherited.
		SecurityDescriptor: fmt.Sprintf("O:%[1]sD:P(A;;GA;;;%[1]s)", sid),
	})
}

func listenChannel(dir, channel string) (net.Listener, error) {
	sid, err := userSID()
	if err != nil {
		return nil, err
	}
	return listenPrivate(pipeName(dir, sid)+"-"+channel, sid)
}

func dialInstance(dir string) (net.Conn, error) { return dialPrivate(dir, "") }

func dialChannel(dir, channel string) (net.Conn, error) { return dialPrivate(dir, "-"+channel) }

func dialPrivate(dir, suffix string) (net.Conn, error) {
	sid, err := userSID()
	if err != nil {
		return nil, err
	}
	timeout := handoverTimeout
	conn, err := winio.DialPipe(pipeName(dir, sid)+suffix, &timeout)
	if err != nil {
		if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			return nil, errStranger
		}
		return nil, err
	}
	// Another user could have made a pipe of this name first.
	if !ownedBy(conn, sid) {
		conn.Close()
		return nil, errStranger
	}
	return conn, nil
}

func ownedBy(conn net.Conn, sid *windows.SID) bool {
	f, ok := conn.(interface{ Fd() uintptr })
	if !ok {
		return false
	}
	sd, err := windows.GetSecurityInfo(windows.Handle(f.Fd()), windows.SE_KERNEL_OBJECT, windows.OWNER_SECURITY_INFORMATION)
	if err != nil {
		return false
	}
	owner, _, err := sd.Owner()
	return err == nil && owner != nil && owner.Equals(sid)
}

// sameUser: the pipe's access list lets nobody else in.
func sameUser(net.Conn) bool { return true }

func closedPipe(err error) bool { return errors.Is(err, winio.ErrPipeListenerClosed) }
