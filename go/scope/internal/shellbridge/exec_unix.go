// SPDX-License-Identifier: Apache-2.0

//go:build linux || darwin

package shellbridge

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

// maxDrain is how much output is still read after the shell has ended: more than a pipe
// holds, so only a process that left the job can write more.
const maxDrain = 1 << 20

// posixShell runs commands as this process's own account, each in a session and process
// group of its own.
type posixShell struct {
	// home is where commands start.
	home string
	env  func() []string
}

// startDir is where a command starts: a relative cwd is one in home.
func startDir(home, cwd string) string {
	if filepath.IsAbs(cwd) {
		return cwd
	}
	return filepath.Join(home, cwd)
}

func withEnv(env []string, more map[string]string) []string {
	out := env[:len(env):len(env)]
	for name, value := range more {
		out = append(out, name+"="+value) // the last one of a name counts
	}
	return out
}

func (p posixShell) Run(ctx context.Context, c Command, started func(), output Output) (Result, error) {
	failed := refuse(shellv1.CodeExecFailed, "the shell couldn't be started there")
	if ctx.Err() != nil {
		return Result{}, failed
	}
	text := c.Text
	if strings.HasPrefix(text, "-") || strings.HasPrefix(text, "+") {
		text = " " + text // else the shell takes it for an option
	}
	cmd := exec.Command("/bin/sh", "-c", text)
	cmd.Dir, cmd.Env = startDir(p.home, c.Cwd), withEnv(p.env(), c.Env)
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	var read, write [2]*os.File
	closeAll := func(files [2]*os.File) {
		for _, f := range files {
			if f != nil {
				f.Close()
			}
		}
	}
	defer func() { closeAll(read) }()
	for i := range read {
		var err error
		if read[i], write[i], err = os.Pipe(); err != nil {
			closeAll(write)
			return Result{}, failed
		}
	}
	cmd.Stdout, cmd.Stderr = write[0], write[1]
	err := cmd.Start()
	closeAll(write)
	if err != nil {
		return Result{}, failed
	}
	started()

	pid := cmd.Process.Pid // and the ID of its process group
	kill := func() { _ = syscall.Kill(-pid, syscall.SIGKILL) }
	exited := make(chan struct{})
	go func() {
		defer close(exited)
		waitExit(pid)
	}()
	var pumps sync.WaitGroup
	pumps.Go(func() { pump(read[0], shellv1.Stdout, output) })
	pumps.Go(func() { pump(read[1], shellv1.Stderr, output) })

	killed := false
	select {
	case <-exited:
	case <-ctx.Done():
		killed = true
		kill()
		<-exited
	}
	// What the command left in the background. The shell isn't reaped yet, so the group's ID
	// is still its own.
	kill()
	_ = cmd.Wait()
	for _, f := range read {
		_ = f.SetReadDeadline(time.Now())
	}
	pumps.Wait()

	status, _ := cmd.ProcessState.Sys().(syscall.WaitStatus)
	if !status.Signaled() {
		code := int32(status.ExitStatus())
		return Result{ExitCode: &code}, nil // also when it ended by itself just before kill
	}
	return Result{Signal: unix.SignalName(status.Signal()), Killed: killed}, nil
}

// pump passes on what f has, until its end, or until its deadline and what is in it then.
func pump(f *os.File, stream shellv1.OutputStream, output Output) {
	buf := make([]byte, outputChunk)
	for {
		n, err := f.Read(buf)
		if n > 0 && output(stream, buf[:n]) != nil {
			return
		}
		if errors.Is(err, os.ErrDeadlineExceeded) {
			break
		}
		if err != nil {
			return
		}
	}
	raw, err := f.SyscallConn()
	if err != nil {
		return
	}
	for left := maxDrain; left > 0; {
		n := 0
		// The pipe doesn't block: EAGAIN means that it is empty.
		if raw.Control(func(fd uintptr) { n, err = unix.Read(int(fd), buf) }) != nil {
			return
		}
		if err == unix.EINTR {
			continue
		}
		if err != nil || n <= 0 || output(stream, buf[:n]) != nil {
			return
		}
		left -= n
	}
}
