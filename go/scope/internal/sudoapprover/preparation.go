// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"time"

	"golang.org/x/sys/unix"
)

// Runs the preparation of a job and takes over what it leaves behind: what it prints, for
// the admin to read, and the plan that the approved run uses. The preparation isn't root, so
// nothing of it is trusted: neither to end, nor to leave its files alone afterwards.

const (
	maxPlan   = 64 * 1024 * 1024 // The largest saved plan.
	maxErrors = 64 * 1024        // How much of the error output is kept.
)

// How a preparation ended.
const (
	endExited = iota
	endPrintedTooMuch
	endTimedOut
	endCancelled
)

type captured struct {
	end            int
	code           int32 // Of endExited.
	stdout, stderr []byte
}

// pipe is read without ever waiting for it: a process that got away could keep it open for
// good.
type pipe struct {
	fd    int // -1: closed at the other end.
	data  []byte
	limit int // Bytes to keep.
	over  bool
}

// read reads what is there now, or at least enough to know that it is too much.
func (p *pipe) read(stopWhenOver bool) error {
	part := make([]byte, 16*1024)
	// Bounded: whoever writes may be as fast as this.
	for range 1024 {
		if p.fd < 0 || p.over && stopWhenOver {
			return nil
		}
		n, err := unix.Read(p.fd, part)
		switch {
		case err == unix.EINTR:
		case err == unix.EAGAIN:
			return nil
		case err != nil:
			return err
		case n == 0:
			p.fd = -1
		default:
			room := p.limit - len(p.data)
			p.data = append(p.data, part[:min(n, room)]...)
			p.over = p.over || n > room
		}
	}
	return nil
}

// capture runs the command to its end or to one of its limits, and then ends everything that
// it started. The command's output must be piped.
func capture(c *command, timeout, grace time.Duration, cancelled func() bool) (*captured, error) {
	started, err := c.start()
	if err != nil {
		return nil, fmt.Errorf("it can't be started: %w", err)
	}
	defer started.closePipes()
	deadline := time.Now().Add(timeout)
	entry, ok := readProcess(started.pid)
	if !ok {
		// It couldn't be stopped with what it started.
		_ = unix.Kill(started.pid, unix.SIGKILL)
		_, _ = started.wait()
		return nil, errors.New("/proc can't be read")
	}
	out, errs := &pipe{fd: int(started.stdout.Fd()), limit: maxDetails}, &pipe{fd: int(started.stderr.Fd()), limit: maxErrors}
	end, err := watchPipes(entry.process, out, errs, deadline, cancelled)
	entry.stop(grace)
	code, waited := started.wait()
	if err == nil {
		err = waited
	}
	if err == nil && end == endExited {
		if err = out.read(true); err == nil {
			err = errs.read(false)
		}
		if out.over {
			end = endPrintedTooMuch
		}
	}
	if err != nil {
		return nil, fmt.Errorf("its output can't be read: %w", err)
	}
	return &captured{end, code, out.data, errs.data}, nil
}

func watchPipes(p process, out, errs *pipe, deadline time.Time, cancelled func() bool) (int, error) {
	for _, pipe := range []*pipe{out, errs} {
		if err := unix.SetNonblock(pipe.fd, true); err != nil {
			return 0, err
		}
	}
	for {
		if err := out.read(true); err != nil {
			return 0, err
		}
		if err := errs.read(false); err != nil {
			return 0, err
		}
		switch {
		case out.over:
			return endPrintedTooMuch, nil
		// Not waited for yet, so that its number isn't used again before the rest is stopped
		// too.
		case !p.isRunning():
			return endExited, nil
		case cancelled():
			return endCancelled, nil
		case !time.Now().Before(deadline):
			return endTimedOut, nil
		}
		// One that is closed has the number -1, which poll skips.
		fds := []unix.PollFd{{Fd: int32(out.fd), Events: unix.POLLIN}, {Fd: int32(errs.fd), Events: unix.POLLIN}}
		if _, err := unix.Poll(fds, 50); err != nil && err != unix.EINTR {
			return 0, err
		}
	}
}

// planFolder belongs to the preparation's account, for its plan.
type planFolder struct {
	path string
	uid  uint32
}

// newPlanFolder makes the folder id in parent, which only root may be able to change. The
// caller removes it.
func newPlanFolder(parent, id string, uid, trusted uint32) (*planFolder, error) {
	// Others may pass through, but not look around.
	if err := os.MkdirAll(parent, 0o711); err != nil {
		return nil, at(parent, err)
	}
	real, err := canonical(parent)
	if err != nil {
		return nil, at(parent, err)
	}
	if err := onlyChangeableBy(real, trusted); err != nil {
		return nil, err
	}
	f := &planFolder{join(real, id), uid}
	if err := os.Mkdir(f.path, 0o700); err != nil {
		return nil, at(f.path, err)
	}
	if err := os.Lchown(f.path, int(uid), -1); err != nil {
		f.remove()
		return nil, at(f.path, err)
	}
	return f, nil
}

func (f *planFolder) plan() string { return join(f.path, "plan") }

// read reads the plan once. What happens to the file later doesn't matter.
func (f *planFolder) read() ([]byte, error) {
	file, err := openNoWait(f.plan(), unix.O_NOFOLLOW)
	if missing(err) {
		return nil, errors.New("it wrote no plan")
	}
	if err != nil {
		return nil, fmt.Errorf("its plan can't be opened: %w", err)
	}
	defer file.Close()
	m, err := fstat(file)
	if err != nil {
		return nil, fmt.Errorf("its plan can't be read: %w", err)
	}
	// Not a link to a file that this service can read and the account can't.
	if !isFile(m) || m.Uid != f.uid || m.Nlink != 1 {
		return nil, errors.New("its plan is not a regular file of its own")
	}
	data, err := io.ReadAll(io.LimitReader(file, maxPlan+1))
	switch {
	case err != nil:
		return nil, fmt.Errorf("its plan can't be read: %w", cause(err))
	case len(data) == 0:
		return nil, errors.New("its plan is empty")
	case len(data) > maxPlan:
		return nil, errors.New("its plan is larger than 64 MiB: split the change")
	}
	return data, nil
}

// remove doesn't follow symlinks, also not ones that appear meanwhile.
func (f *planFolder) remove() {
	if err := os.RemoveAll(f.path); err != nil {
		log.Printf("can't remove %s: %v", f.path, err)
	}
}
