// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

const (
	supported     = true
	configFile    = "/etc/workfort/sudo-approver.toml"
	defaultSocket = "/run/workfort-sudo-approver/approver.sock"
	// Between two tries. Most machines have no service, and a look is cheap.
	minRetry = time.Second
	maxRetry = 30 * time.Second
)

// socketPath is where the service listens: its config says so, if there is one that only
// root (or trusted) can change.
func socketPath(config string, trusted uint32) string {
	real, err := filepath.EvalSymlinks(config)
	if err != nil || onlyChangeableBy(real, trusted) != nil {
		return defaultSocket
	}
	text, err := os.ReadFile(real)
	if err != nil {
		return defaultSocket
	}
	if path := socketSetting(string(text)); filepath.IsAbs(path) {
		return path
	}
	return defaultSocket
}

// onlyChangeableBy checks every part of path, an absolute one without symlinks: it must
// belong to root or uid and not be writable by others. A sticky directory such as /tmp may
// be, because others can't rename or remove what isn't theirs in it.
func onlyChangeableBy(path string, uid uint32) error {
	for part := path; ; part = filepath.Dir(part) {
		info, err := os.Lstat(part)
		if err != nil {
			return err
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		sticky := info.IsDir() && info.Mode()&fs.ModeSticky != 0 && part != path
		switch {
		case info.Mode()&fs.ModeSymlink != 0:
			return fmt.Errorf("%s is a symlink", part)
		case !ok || stat.Uid != 0 && stat.Uid != uid:
			return fmt.Errorf("%s doesn't belong to root", part)
		case info.Mode().Perm()&0o022 != 0 && !sticky:
			return fmt.Errorf("%s is writable by others", part)
		}
		if part == filepath.Dir(part) {
			return nil
		}
	}
}

// socketSetting reads socket_path from the config, which is TOML. It stands before the
// first table, as one string on one line. "": it isn't set, or not in that form.
func socketSetting(text string) string {
	s := bufio.NewScanner(strings.NewReader(text))
	for s.Scan() {
		line := strings.TrimSpace(s.Text())
		if strings.HasPrefix(line, "[") {
			return ""
		}
		key, value, ok := strings.Cut(line, "=")
		if !ok || strings.Trim(strings.TrimSpace(key), `"'`) != "socket_path" {
			continue
		}
		value = strings.TrimSpace(value)
		var rest string
		switch {
		case strings.HasPrefix(value, "'"):
			value, rest, ok = strings.Cut(value[1:], "'")
		case strings.HasPrefix(value, `"`):
			quoted, err := strconv.QuotedPrefix(value)
			if err != nil {
				return ""
			}
			rest = value[len(quoted):]
			value, err = strconv.Unquote(quoted)
			ok = err == nil
		default:
			return ""
		}
		if rest = strings.TrimSpace(rest); !ok || rest != "" && !strings.HasPrefix(rest, "#") {
			return ""
		}
		return value
	}
	return ""
}

// peerUID is the user that the process at the other end had when it began to listen.
func peerUID(conn *net.UnixConn) (uint32, error) {
	raw, err := conn.SyscallConn()
	if err != nil {
		return 0, err
	}
	var cred *unix.Ucred
	var failed error
	if err := raw.Control(func(fd uintptr) { cred, failed = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED) }); err != nil {
		return 0, err
	}
	if failed != nil {
		return 0, failed
	}
	return cred.Uid, nil
}

// dialService connects to the service at path, which must be uid's.
func dialService(ctx context.Context, path string, uid uint32) (net.Conn, error) {
	conn, err := new(net.Dialer).DialContext(ctx, "unix", path)
	if err != nil {
		return nil, err
	}
	// Only root's service gets to put requests on the screen.
	if peer, err := peerUID(conn.(*net.UnixConn)); err != nil || peer != uid {
		conn.Close()
		return nil, errNotRoots
	}
	return conn, nil
}

var errNotRoots = errors.New("the socket isn't root's")

// stayConnected serves one connection after the other until ctx ends.
func (h *hub) stayConnected(ctx context.Context) {
	h.keepConnecting(ctx, func(ctx context.Context) (net.Conn, error) {
		return dialService(ctx, socketPath(configFile, 0), 0)
	}, minRetry)
}

func (h *hub) keepConnecting(ctx context.Context, dial func(context.Context) (net.Conn, error), first time.Duration) {
	wait := first
	for ctx.Err() == nil {
		conn, err := dial(ctx)
		switch {
		case err == nil:
			since := time.Now()
			slog.Info("sudo approvals: connected")
			if err := h.serve(ctx, conn); err != nil && ctx.Err() == nil {
				slog.Warn("sudo approvals: connection lost", "err", err)
			} else {
				slog.Info("sudo approvals: the connection was closed")
			}
			if time.Since(since) > maxRetry {
				wait = first
			}
		case errors.Is(err, errNotRoots):
			slog.Warn("sudo approvals: not connected", "err", err)
		default:
			slog.Debug("sudo approvals: not connected", "err", err)
		}
		pause(ctx, wait, nil)
		wait = min(wait*2, maxRetry)
	}
}
