// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/signal"
	"runtime"
	"strconv"
	"sync/atomic"
	"syscall"

	"golang.org/x/sys/unix"
)

// Starts commands through sudo, without a terminal: approved ones and jobs as root, and the
// preparation of a job as its own account.
//
// Go can't run code of its own between fork and exec. What has to happen there, this
// program does as a short-lived process of itself (RunLauncher), which then becomes sudo.
// So the process keeps its number and its start time.

type launch struct {
	sudo string
	// user is the account it runs as.
	user   string
	target Target
	args   []string
	// output names the files for what it prints. nil: pipes.
	output func(stream string) string
	// process is where the process leaves a copy of its /proc/self/stat before the program
	// starts. "": nowhere.
	process string
}

// launcherArg is the first argument of the launcher. Nobody types it.
const launcherArg = "\x01launch"

// The launcher's files, after the three usual ones.
const (
	fdCwd = iota + 3
	fdFailed
	fdProcess
)

// child is a started process. It isn't waited for by anything but wait and tryWait, so that
// its number isn't used again before.
type child struct {
	pid            int
	stdout, stderr *os.File // Only of pipes.
}

// command is a launch that is ready: everything that can fail before the start was done.
type command struct {
	argv, env []string
	files     []*os.File // In the order of the child's file numbers.
	pipes     [2]*os.File
}

func (c *command) close() {
	for _, f := range c.files {
		f.Close()
	}
	for _, f := range c.pipes {
		f.Close()
	}
}

func (l launch) command() (c *command, err error) {
	if !canLaunch.Load() {
		return nil, errors.New("this program can't start commands: it doesn't call RunLauncher")
	}
	c = &command{}
	defer func() {
		if err != nil {
			c.close()
			c = nil
		}
	}()
	add := func(f *os.File, err error) error {
		if err == nil {
			c.files = append(c.files, f)
		}
		return err
	}
	create := func(path string) error {
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_APPEND|os.O_CREATE|os.O_EXCL, 0o600)
		if add(f, err) != nil {
			return fmt.Errorf("the output can't be stored: %w", cause(err))
		}
		return nil
	}
	if err := add(os.Open("/dev/null")); err != nil {
		return c, err
	}
	for i, stream := range []string{stdout, stderr} {
		if l.output != nil {
			if err := create(l.output(stream)); err != nil {
				return c, err
			}
			continue
		}
		r, w, err := os.Pipe()
		if err != nil {
			return c, err
		}
		c.pipes[i] = r
		c.files = append(c.files, w)
	}
	// Opened once, so that the folder that is checked is the one that is used.
	if err := add(os.OpenFile(l.target.Cwd, os.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW, 0)); err != nil {
		return c, at(l.target.Cwd, err)
	}
	m, err := fstat(c.files[fdCwd])
	if err != nil {
		return c, err
	}
	if uint64(m.Dev) != l.target.CwdDev || m.Ino != l.target.CwdIno {
		return c, fmt.Errorf("the folder %s changed after the request was made", l.target.Cwd)
	}
	c.files = append(c.files, nil) // fdFailed: see start.
	keeps := "-"
	if l.process != "" {
		if err := create(l.process); err != nil {
			return c, err
		}
		keeps = "process"
	}
	// The command, not sudo, gets what follows --, and it is an absolute path, so nothing in
	// it is read as an option or a variable.
	c.argv = append([]string{approver, launcherArg, keeps, l.sudo, "-n", "-H", "-u", l.user, "--", l.target.RunPath}, l.args...)
	c.env = []string{"PATH=" + securePath, "USER=" + l.user, "LOGNAME=" + l.user, "SHELL=/bin/sh", "LANG=C.UTF-8"}
	// sudo -H sets the account's own.
	if l.user == "root" {
		c.env = append(c.env, "HOME=/root")
	}
	return c, nil
}

// start starts the command. An error means that it didn't start, and never will.
func (c *command) start() (*child, error) {
	defer func() {
		for _, f := range c.files {
			f.Close()
		}
	}()
	failed, w, err := os.Pipe()
	if err != nil {
		c.pipes[0].Close()
		c.pipes[1].Close()
		return nil, err
	}
	defer failed.Close()
	c.files[fdFailed] = w
	fds := make([]uintptr, len(c.files))
	for i, f := range c.files {
		fds[i] = f.Fd()
	}
	// A session of its own: no terminal, and no signals meant for us. The launcher closes all
	// files but the first three before the command starts.
	pid, err := syscall.ForkExec("/proc/self/exe", c.argv, &syscall.ProcAttr{
		Env: c.env, Files: fds, Sys: &syscall.SysProcAttr{Setsid: true},
	})
	runtime.KeepAlive(c.files)
	w.Close()
	started := &child{pid, c.pipes[0], c.pipes[1]}
	if err == nil {
		// Ends when the launcher has become sudo.
		var why []byte
		if why, err = io.ReadAll(failed); err == nil && len(why) == 0 {
			return started, nil
		}
		if err == nil {
			err = errors.New(string(why))
		} else {
			_ = unix.Kill(pid, unix.SIGKILL)
		}
		_, _ = started.wait()
	}
	started.closePipes()
	return nil, err
}

func (c *child) closePipes() {
	c.stdout.Close()
	c.stderr.Close()
}

// canLaunch: this program has called RunLauncher. One that never does would run itself again
// and again instead of the command.
var canLaunch atomic.Bool

// RunLauncher does the launcher's part, if this process is one, and then doesn't return. The
// main function must call it before anything else. Without it no command starts.
func RunLauncher() {
	canLaunch.Store(true)
	if len(os.Args) < 5 || os.Args[1] != launcherArg {
		return
	}
	err := closeOnExecFrom(fdCwd)
	if err == nil {
		err = becomeCommand(os.Args[2] == "process", os.Args[3:])
	}
	_, _ = unix.Write(fdFailed, []byte(err.Error()))
	os.Exit(127)
}

// closeOnExecFrom has the next exec close every file from first on: the launcher's own, and
// any that the service itself was started with, which the fork copies too. An error means that
// some may stay open, so nothing may be started.
func closeOnExecFrom(first int) error {
	if unix.CloseRange(uint(first), math.MaxUint32, unix.CLOSE_RANGE_CLOEXEC) == nil {
		return nil
	}
	return closeOnExecEach(first) // Linux before 5.11, or a filter that doesn't know the call.
}

func closeOnExecEach(first int) error {
	const failed = "the open files can't be closed: %w"
	open, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		return fmt.Errorf(failed, err)
	}
	for _, f := range open {
		fd, err := strconv.Atoi(f.Name())
		if err != nil {
			return fmt.Errorf(failed, err)
		}
		if fd < first {
			continue
		}
		// EBADF: the one that listed the folder, closed by now.
		if _, err := unix.FcntlInt(uintptr(fd), unix.F_SETFD, unix.FD_CLOEXEC); err != nil && err != unix.EBADF {
			return fmt.Errorf(failed, err)
		}
	}
	return nil
}

func becomeCommand(keep bool, argv []string) error {
	if err := unix.Fchdir(fdCwd); err != nil {
		return err
	}
	unix.Umask(0o022)
	if keep {
		stat, err := os.ReadFile("/proc/self/stat")
		if err != nil {
			return err
		}
		if n, err := unix.Write(fdProcess, stat); err != nil || n != len(stat) {
			return errors.Join(unix.EIO, err)
		}
	}
	// systemd has its services ignore this one, which a command would inherit. A signal that
	// is caught is back at its default after the exec.
	signal.Notify(make(chan os.Signal, 1), unix.SIGPIPE)
	return unix.Exec(argv[0], argv, os.Environ())
}

// exitCode is the exit code as a shell reports it.
func exitCode(s unix.WaitStatus) int32 {
	if s.Exited() {
		return int32(s.ExitStatus())
	}
	return 128 + int32(s.Signal())
}

func (c *child) wait() (int32, error) {
	var s unix.WaitStatus
	err := retry(func() error { _, err := unix.Wait4(c.pid, &s, 0, nil); return err })
	return exitCode(s), err
}

// tryWait doesn't wait. Not ended without an error: it still runs.
func (c *child) tryWait() (code int32, ended bool, err error) {
	var s unix.WaitStatus
	var pid int
	err = retry(func() (err error) { pid, err = unix.Wait4(c.pid, &s, unix.WNOHANG, nil); return err })
	return exitCode(s), err == nil && pid == c.pid, err
}
