// SPDX-License-Identifier: Apache-2.0

//go:build linux

package thiscomputer

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Work-Fort/Scope/go/scope/internal/deviceipc"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

const supported = true

const maxStatus = 256 << 10

func (c *Computer) init() {
	if c.o.socket == "" {
		c.o.socket, c.o.file = deviceipc.Socket, deviceipc.StatusFile
	}
	if c.o.authorize == nil {
		c.o.authorize = authorize
	}
}

// Run follows the service until ctx ends.
func (c *Computer) Run(ctx context.Context) {
	var finding sync.WaitGroup
	finding.Go(func() { c.findFort(ctx) })
	defer finding.Wait()
	for ctx.Err() == nil {
		if err := c.follow(ctx); err != nil && ctx.Err() == nil {
			slog.Debug("this computer: no service", "error", err)
		}
		c.refresh()
		t := time.NewTimer(10 * time.Second)
		select {
		case <-ctx.Done():
		case <-c.wake:
		case <-t.C:
		}
		t.Stop()
	}
}

// follow reads the socket until it ends.
func (c *Computer) follow(ctx context.Context) error {
	conn, err := (&net.Dialer{Timeout: 5 * time.Second}).DialContext(ctx, "unix", c.o.socket)
	if err != nil {
		return err
	}
	defer conn.Close()
	defer context.AfterFunc(ctx, func() { conn.Close() })()
	// The service is root's. Nobody else can be there, unless something is very wrong.
	if uid, err := owner(conn.(*net.UnixConn)); err != nil || uid != c.o.owner {
		return errors.Join(errors.New("the socket isn't the service's"), err)
	}
	send := func(d *sentinelv1.RestartDecision) error {
		line, err := sentinelv1.Encode(d)
		if err != nil {
			return err
		}
		_ = conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
		_, err = conn.Write(append(line, '\n'))
		return err
	}
	in := bufio.NewScanner(conn)
	in.Buffer(nil, maxStatus)
	defer func() {
		c.mu.Lock()
		c.send = nil
		c.mu.Unlock()
	}()
	for in.Scan() {
		s := new(sentinelv1.LocalDeviceStatus)
		if err := sentinelv1.Decode(in.Bytes(), s); err != nil {
			return err
		}
		c.set(s, send)
	}
	return in.Err()
}

func owner(c *net.UnixConn) (uid uint32, err error) {
	raw, err := c.SyscallConn()
	if err != nil {
		return 0, err
	}
	var failed error
	err = raw.Control(func(fd uintptr) {
		var cred *unix.Ucred
		if cred, failed = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED); failed == nil {
			uid = cred.Uid
		}
	})
	return uid, errors.Join(err, failed)
}

// refresh reads the service's file, if the service itself isn't there.
func (c *Computer) refresh() {
	c.mu.Lock()
	connected := c.send != nil
	c.mu.Unlock()
	if connected {
		return
	}
	s, err := c.readFile()
	if err != nil {
		slog.Warn("this computer: the status can't be read", "error", err)
		return // what was known before stays
	}
	// A notice only counts from the service itself.
	s.RestartNotice = nil
	c.mu.Lock()
	connected = c.send != nil
	c.mu.Unlock()
	if !connected {
		c.set(s, nil)
	}
}

func (c *Computer) readFile() (*sentinelv1.LocalDeviceStatus, error) {
	s := new(sentinelv1.LocalDeviceStatus)
	f, err := os.Open(c.o.file)
	if errors.Is(err, os.ErrNotExist) {
		return s, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if st, ok := info.Sys().(*syscall.Stat_t); !ok || st.Uid != c.o.owner || !info.Mode().IsRegular() {
		return nil, errors.New("it isn't the service's")
	}
	b, err := io.ReadAll(io.LimitReader(f, maxStatus))
	if err != nil {
		return nil, err
	}
	return s, sentinelv1.Decode(b, s)
}

// program is the installed service, which only root can change.
func program() (string, error) {
	for _, p := range deviceipc.Programs {
		info, err := os.Lstat(p)
		if err != nil {
			continue
		}
		if st, ok := info.Sys().(*syscall.Stat_t); ok && st.Uid == 0 && info.Mode().IsRegular() && info.Mode().Perm()&0o022 == 0 {
			return p, nil
		}
	}
	return "", errors.New("workfort-device isn't installed")
}

// authorize starts the service's one action as root, after the system asked for an admin's
// password. Its arguments never change: what to enroll in goes to its input.
func authorize(ctx context.Context, request []byte, answer func(deviceipc.EnrollAnswer)) error {
	p, err := program()
	if err != nil {
		return err
	}
	// Closing the window ends the question for the password. What runs as root after that
	// can't be stopped from here, and comes to its end.
	c := exec.CommandContext(ctx, "pkexec", "--disable-internal-agent", p, deviceipc.EnrollAction)
	c.Stdin = bytes.NewReader(request)
	c.Dir = "/"
	out, err := c.StdoutPipe()
	if err != nil {
		return err
	}
	if err := c.Start(); err != nil {
		return err
	}
	in := bufio.NewScanner(out)
	for in.Scan() {
		answers(in.Bytes(), answer)
	}
	err = c.Wait()
	var exit *exec.ExitError
	if errors.As(err, &exit) && (exit.ExitCode() == 126 || exit.ExitCode() == 127) {
		return fmt.Errorf("%w: %w", errNotAuthorized, err)
	}
	return err
}
