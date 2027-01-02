// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
	"golang.org/x/sys/unix"
)

// The Unix socket: one goroutine per connection, and one more to write to it.

const (
	// maxConnections is how many one user may have at a time.
	maxConnections = 16
	// writeTimeout: a client that doesn't read for this long is dropped.
	writeTimeout = 30 * time.Second
	// waitLimit is how long a wait is held before the wrapper has to ask again.
	waitLimit = 20 * time.Second
)

// LockState makes sure that only one service uses the state folder, for as long as the file
// that it returns is open.
func LockState(stateDir string) (*os.File, error) {
	path := join(stateDir, "lock")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, at(path, err)
	}
	if err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		f.Close()
		return nil, fmt.Errorf("another approver uses %s: %w", stateDir, err)
	}
	return f, nil
}

// Bind binds the socket, replacing the one an earlier run left. Everyone may connect: what
// they can do depends on who they are.
func Bind(path string) (*net.UnixListener, error) {
	if m, err := lstat(path); err == nil {
		if m.Mode&unix.S_IFMT != unix.S_IFSOCK {
			return nil, fmt.Errorf("%s exists and is not a socket", path)
		}
		if err := os.Remove(path); err != nil {
			return nil, at(path, err)
		}
	}
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return nil, at(path, err)
	}
	// As in the Rust service: the file stays, and the next one replaces it.
	l.SetUnlinkOnClose(false)
	if err := os.Chmod(path, 0o666); err != nil {
		l.Close()
		return nil, at(path, err)
	}
	return l, nil
}

// Serve serves connections until the listener is closed.
func (s *Service) Serve(l *net.UnixListener) error {
	stop := make(chan struct{})
	defer close(stop)
	go func() {
		for {
			select {
			case <-stop:
				return
			case <-time.After(time.Second):
				s.tick()
			}
		}
	}()
	var mu sync.Mutex
	connections := map[uint32]int{}
	count := func(uid uint32, change int) int {
		mu.Lock()
		defer mu.Unlock()
		connections[uid] += change
		n := connections[uid]
		if n == 0 {
			delete(connections, uid)
		}
		return n
	}
	for {
		c, err := l.AcceptUnix()
		if errors.Is(err, net.ErrClosed) {
			return errors.New("the socket was closed")
		}
		if err != nil {
			log.Printf("can't accept a connection: %v", err)
			time.Sleep(100 * time.Millisecond)
			continue
		}
		uid, err := peer(c)
		if err != nil {
			log.Printf("can't tell who connected: %v", err)
			c.Close()
			continue
		}
		if count(uid, 1) > maxConnections {
			count(uid, -1)
			c.Close()
			continue
		}
		go func() {
			defer count(uid, -1)
			s.connection(uid, c)
		}()
	}
}

// peer is who connected. Only the user ID: the groups in there are those of when the client
// connected.
func peer(c *net.UnixConn) (uint32, error) {
	raw, err := c.SyscallConn()
	if err != nil {
		return 0, err
	}
	var cred *unix.Ucred
	var failed error
	if err := raw.Control(func(fd uintptr) {
		cred, failed = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil {
		return 0, err
	}
	if failed != nil {
		return 0, failed
	}
	return cred.Uid, nil
}

// writeLine writes a line in parts, so that a slow client has time for each.
func writeLine(c net.Conn, line []byte) error {
	line = append(line[:len(line):len(line)], '\n')
	for len(line) > 0 {
		part := line[:min(len(line), 64*1024)]
		if err := c.SetWriteDeadline(time.Now().Add(writeTimeout)); err != nil {
			return err
		}
		if _, err := c.Write(part); err != nil {
			return err
		}
		line = line[len(part):]
	}
	return nil
}

// ServeConn serves one connection of the user uid, whom the caller has made sure of.
func (s *Service) ServeConn(uid uint32, c net.Conn) { s.connection(uid, c) }

// connection serves one connection of the user uid.
func (s *Service) connection(uid uint32, c net.Conn) {
	id, lines, isAdmin := s.connect(uid)
	if !isAdmin {
		defer c.Close()
		s.requester(uid, c)
		return
	}
	written := make(chan struct{})
	go func() {
		defer close(written)
		// This also ends the reading below.
		defer c.Close()
		// Ends when the service drops the session or the client goes.
		for line := range lines {
			if writeLine(c, line) != nil {
				return
			}
		}
	}()
	s.adminMessages(uid, id, c)
	s.disconnect(id)
	<-written
}

// adminMessages serves WorkFort on the desktop of an admin.
func (s *Service) adminMessages(uid uint32, session uint64, c io.Reader) {
	reader := bufio.NewReader(c)
	for {
		line, err := readLine(reader)
		if err != nil {
			return
		}
		// An admin's own jobs, and sudo of an admin where root is one too.
		if r, err := parseRequest(line); err == nil && r.Type != "submit" {
			if reply, err := encode(s.requested(uid, r)); err == nil {
				s.send(session, reply)
			}
			continue
		}
		if id, no := s.adminMessage(uid, session, line); no != nil {
			s.send(session, errorLine(id, no))
			if no.Code == "not_admin" {
				// The writer sends what is queued, then closes the connection.
				return
			}
		}
	}
}

// adminMessage acts on one message. A refusal comes with the ID it is about.
func (s *Service) adminMessage(uid uint32, session uint64, line []byte) (string, *Refusal) {
	unreadable := refuse("invalid", "the message can't be read")
	f, err := parseFields(line)
	if err != nil {
		return "", unreadable
	}
	var kind string
	_ = json.Unmarshal(f.in["type"], &kind)
	if done, no := s.runMessages(uid, session, kind, line); done {
		return "", no
	}
	switch kind {
	case "answer":
		a := &wire.SudoAnswer{}
		if wire.DecodeStrict(line, a) != nil {
			return "", unreadable
		}
		return a.Id, s.answer(uid, a.Id, a.Decision)
	case "finished_ack":
		a := &wire.SudoFinishedAck{}
		if wire.DecodeStrict(line, a) != nil {
			return "", unreadable
		}
		return a.Id, s.acknowledge(uid, a.Id)
	case "sign":
		m := &wire.SudoSign{}
		if wire.DecodeStrict(line, m) != nil {
			return "", unreadable
		}
		signed, id, no := s.sign(uid, m.Request, m.Decision)
		if no == nil {
			s.send(session, frameLine(signed))
		}
		return id, no
	case "sign_job_off":
		m := &wire.SudoSignJobOff{}
		if wire.DecodeStrict(line, m) != nil {
			return "", unreadable
		}
		signed, no := s.signJobOff(uid, m)
		if no == nil {
			s.send(session, frameLine(signed))
		}
		return m.Nonce, no
	case "submit":
		// The wrapper, run by an admin. This refuses it, and logs that.
		_, _, no := s.submit(uid, Submit{})
		return "", no
	}
	return "", refuse("unknown_type", "unknown message type")
}

// requester serves the wrapper, or anyone else who isn't an admin.
func (s *Service) requester(uid uint32, c net.Conn) {
	reader := bufio.NewReader(c)
	for {
		line, err := readLine(reader)
		if err != nil {
			return
		}
		var reply any
		r, err := parseRequest(line)
		if err != nil {
			reply = refused("", refuse("invalid", "the message can't be read: "+err.Error()))
		} else {
			reply = s.requested(uid, r)
		}
		b, err := encode(reply)
		if err != nil || writeLine(c, b) != nil {
			return
		}
		if status, ok := reply.(statusReply); ok && r.Type == "status" && status.ended() {
			s.resultRead(uid, r.ID)
		}
	}
}

func refused(id string, no *Refusal) errorReply { return errorReply{"error", id, no.Code, no.Message} }

// requested does what the wrapper asks, and returns the reply.
func (s *Service) requested(uid uint32, r request) (reply any) {
	id, no := "", (*Refusal)(nil)
	switch r.Type {
	case "submit":
		var m submittedReply
		m.Type = "submitted"
		m.ID, m.Existing, no = s.submit(uid, r.Submit)
		reply = m
	case "status", "cancel":
		id = r.ID
		m := statusReply{Type: "status"}
		limit := time.Duration(0)
		if r.Wait {
			limit = waitLimit
		}
		switch {
		case r.Type == "cancel":
			m.Status, no = s.cancel(uid, id)
		case s.jobs.hasRun(id):
			m.Status, no = s.jobs.wait(uid, id, limit)
		default:
			m.Status, no = s.wait(uid, id, limit)
		}
		reply = m
	case "output":
		id = r.ID
		m := outputReply{Type: "output"}
		if s.jobs.hasRun(id) {
			m.Data, no = s.jobs.output(uid, id, r.Stream, r.Offset)
		} else {
			m.Data, no = s.output(uid, id, r.Stream, r.Offset)
		}
		reply = m
	case "job_start":
		m := startedReply{Type: "job_started"}
		m.ID, m.Asks, no = s.startJob(uid, r.Job, r.Inputs, r.NotifyAgentID)
		reply = m
	case "job_list":
		m := jobListReply{Type: "job_list"}
		m.Jobs, no = s.jobs.list(uid)
		reply = m
	case "job_runs":
		m := jobRunsReply{Type: "job_runs"}
		m.Runs, no = s.jobs.recent(uid, r.OneJob)
		reply = m
	case "job_switch":
		no = s.jobs.setEnabled(uid, r.Job, r.Enabled)
		reply = switchedReply{"job_switched"}
	}
	if no != nil {
		return refused(id, no)
	}
	return reply
}
