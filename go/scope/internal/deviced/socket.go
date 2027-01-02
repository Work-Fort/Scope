// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"net"
	"os"
	"slices"
	"strings"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Work-Fort/Scope/go/scope/internal/deviceipc"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/sentinelv1"
)

// The socket that every user of the computer may open: see "Local status" in
// device_protocol.proto. It has no other request than a RestartDecision.

const (
	maxConns     = 64
	maxUserConns = 8
	maxDecision  = 4 << 10
)

// Listen opens the socket in the folder that systemd makes for the service.
func Listen() (*net.UnixListener, error) { return listen(deviceipc.Socket) }

func listen(path string) (*net.UnixListener, error) {
	if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o666); err != nil {
		l.Close()
		return nil, err
	}
	return l, nil
}

// peer is the process at the other end, as the kernel says.
type peer struct {
	uid uint32
	pid int32
}

func peerOf(c *net.UnixConn) (p peer, err error) {
	raw, err := c.SyscallConn()
	if err != nil {
		return p, err
	}
	var failed error
	err = raw.Control(func(fd uintptr) {
		var cred *unix.Ucred
		if cred, failed = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED); failed == nil {
			p = peer{cred.Uid, cred.Pid}
		}
	})
	return p, errors.Join(err, failed)
}

// isDesktop goes by the program, which only root can put there.
func isDesktop(p peer) bool {
	exe, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", p.pid))
	// After an update the running one has no file any more.
	return err == nil && slices.Contains(desktopPrograms, strings.TrimSuffix(exe, " (deleted)"))
}

// conn is one that looks on.
type conn struct {
	*net.UnixConn
	peer    peer
	desktop bool
	// lines has the newest status only.
	lines chan []byte
}

// offer replaces a status that wasn't sent yet. With the lock of the daemon.
func (c *conn) offer(line []byte) {
	select {
	case <-c.lines:
	default:
	}
	c.lines <- line
}

func (d *daemon) accept(l *net.UnixListener) {
	for {
		c, err := l.AcceptUnix()
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if err != nil {
			log.Printf("the local socket: %v", err)
			select {
			case <-d.stop:
				return
			case <-time.After(time.Second):
			}
			continue
		}
		d.work.Go(func() {
			defer c.Close()
			d.talk(c)
		})
	}
}

// hangUp ends all connections.
func (d *daemon) hangUp() {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.closed = true
	for c := range d.conns {
		c.Close()
	}
}

func (d *daemon) talk(u *net.UnixConn) {
	p, err := peerOf(u)
	if err != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	c := &conn{UnixConn: u, peer: p, lines: make(chan []byte, 1)}
	if d.isDesktop(p) {
		sessions, err := d.machine.sessions(ctx)
		c.desktop = err == nil && slices.ContainsFunc(sessions, func(s session) bool { return s.uid == p.uid && s.here() })
	}
	d.mu.Lock()
	same := 0
	for o := range d.conns {
		if o.peer.uid == p.uid {
			same++
		}
	}
	first, err := sentinelv1.Encode(d.status())
	if err != nil || d.closed || len(d.conns) >= maxConns || same >= maxUserConns {
		d.mu.Unlock()
		return
	}
	c.offer(first)
	d.conns[c] = true
	d.mu.Unlock()
	if c.desktop {
		d.nudge() // a notice may be shown now
	}
	defer func() {
		d.mu.Lock()
		delete(d.conns, c)
		d.mu.Unlock()
	}()
	d.work.Go(func() {
		for {
			select {
			case <-ctx.Done():
				return
			case line := <-c.lines:
				_ = u.SetWriteDeadline(time.Now().Add(10 * time.Second))
				if _, err := u.Write(append(slices.Clone(line), '\n')); err != nil {
					u.Close()
					return
				}
			}
		}
	})
	in := bufio.NewScanner(u)
	in.Buffer(nil, maxDecision)
	for in.Scan() {
		var choice sentinelv1.RestartDecision
		err := sentinelv1.DecodeStrict(in.Bytes(), &choice)
		if err != nil {
			return // it speaks another language
		}
		if err := d.decide(ctx, p, &choice); err != nil {
			log.Printf("a decision of user %d isn't taken: %v", p.uid, err)
		}
		// The answer is the next status, also when it says the same.
		d.mu.Lock()
		if line, err := sentinelv1.Encode(d.status()); err == nil {
			c.offer(line)
		}
		d.mu.Unlock()
	}
}
