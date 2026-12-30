// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"sync"
	"time"
)

// ErrRunning: WorkFort runs already and took the arguments of this start, which
// should end now, successfully.
var ErrRunning = errors.New("WorkFort is already running")

const (
	maxHandover     = 64 << 10
	handoverTimeout = 5 * time.Second
)

type handover struct {
	Args []string `json:"args"`
}

// Instance is the claim to be the only WorkFort of this user, until Close.
type Instance struct {
	dir      string
	listener net.Listener
	release  func()
	once     sync.Once
}

// Acquire makes this process the only WorkFort of the user, or hands args to the
// one that runs and returns ErrRunning. second gets the arguments of later
// starts, on a goroutine of its own. dir is private to the user and the same for
// every start: InstanceDir.
func Acquire(dir string, args []string, second func(args []string)) (*Instance, error) {
	// The other one may be about to listen, or about to end.
	deadline := time.Now().Add(handoverTimeout)
	for {
		i, err := claim(dir)
		if err == nil {
			go i.serve(second)
			return i, nil
		}
		if !errors.Is(err, errClaimed) {
			return nil, err
		}
		if err = hand(dir, args); err == nil {
			return nil, ErrRunning
		}
		if errors.Is(err, errStranger) || time.Now().After(deadline) {
			return nil, fmt.Errorf("WorkFort is running, but doesn't answer: %w", err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

var (
	errClaimed  = errors.New("claimed by another process")
	errStranger = errors.New("it belongs to another user")
)

func hand(dir string, args []string) error {
	data, err := json.Marshal(handover{args})
	if err != nil {
		return err
	}
	if len(data) >= maxHandover {
		return errors.New("too many arguments")
	}
	conn, err := dialInstance(dir)
	if err != nil {
		return err
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(handoverTimeout))
	if _, err := conn.Write(append(data, '\n')); err != nil {
		return err
	}
	if answer, err := bufio.NewReader(io.LimitReader(conn, 16)).ReadString('\n'); err != nil || answer != "ok\n" {
		return errors.New("it did not take the arguments")
	}
	return nil
}

func (i *Instance) serve(second func([]string)) {
	for {
		conn, err := i.listener.Accept()
		if errors.Is(err, net.ErrClosed) || err != nil && closedPipe(err) {
			return
		}
		if err != nil {
			slog.Warn("second start not accepted", "error", err)
			time.Sleep(100 * time.Millisecond) // e.g. no file descriptors left
			continue
		}
		go func() {
			defer conn.Close()
			conn.SetDeadline(time.Now().Add(handoverTimeout))
			var h handover
			line, err := bufio.NewReader(io.LimitReader(conn, maxHandover)).ReadBytes('\n')
			if err != nil || !sameUser(conn) || json.Unmarshal(line, &h) != nil {
				slog.Warn("second start refused")
				return
			}
			conn.Write([]byte("ok\n"))
			second(h.Args)
		}()
	}
}

// Listen opens a channel to this WorkFort for the user's other programs, and for no
// other user: a socket next to the instance's, or a pipe. Nothing listens on the
// network. channel is a short word. Close the listener before the instance.
func (i *Instance) Listen(channel string) (net.Listener, error) {
	l, err := listenChannel(i.dir, channel)
	if err != nil {
		return nil, err
	}
	return sameUserListener{l}, nil
}

// Dial connects to a channel of the WorkFort that runs. dir is as in Acquire.
func Dial(dir, channel string) (net.Conn, error) { return dialChannel(dir, channel) }

// sameUserListener drops connections of other users.
type sameUserListener struct{ net.Listener }

func (l sameUserListener) Accept() (net.Conn, error) {
	for {
		conn, err := l.Listener.Accept()
		if err != nil {
			if closedPipe(err) {
				err = net.ErrClosed
			}
			return nil, err
		}
		if sameUser(conn) {
			return conn, nil
		}
		conn.Close()
	}
}

// Close lets another WorkFort start. Call it before update.Relaunch.
func (i *Instance) Close() {
	i.once.Do(func() {
		i.listener.Close()
		i.release()
	})
}
