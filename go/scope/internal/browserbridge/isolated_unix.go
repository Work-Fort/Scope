// SPDX-License-Identifier: Apache-2.0

//go:build linux || darwin

package browserbridge

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// Supported: Launch can work on this system, when a browser is installed.
const Supported = true

// lockFile takes the lock of path, which ends with every process that has the
// file open. busy: someone else has it.
func lockFile(path string, wait bool) (f *os.File, busy bool, err error) {
	f, err = os.OpenFile(path, os.O_RDWR|os.O_CREATE|unix.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, false, err
	}
	how := unix.LOCK_EX
	if !wait {
		how |= unix.LOCK_NB
	}
	for {
		if err = unix.Flock(int(f.Fd()), how); !errors.Is(err, unix.EINTR) {
			break
		}
	}
	if err != nil {
		f.Close()
		return nil, errors.Is(err, unix.EWOULDBLOCK), err
	}
	return f, false, nil
}

// privateDir makes dir, which must be this user's and closed to others.
func privateDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	var st unix.Stat_t
	if err := unix.Lstat(dir, &st); err != nil {
		return err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFDIR || int(st.Uid) != os.Getuid() || st.Mode&0o077 != 0 {
		return fmt.Errorf("%s is not a private directory of this user", dir)
	}
	return nil
}

// Sweep deletes the profiles that a crash left behind. A profile is in use while
// its Scope or its browser still runs: both hold its lock.
func (l Launcher) Sweep() error {
	dir, err := l.dir()
	if err != nil {
		return err
	}
	if err := privateDir(dir); err != nil {
		return err
	}
	// While a new session has a directory but no lock yet, nobody sweeps.
	sweeping, _, err := lockFile(filepath.Join(dir, sweepLock), true)
	if err != nil {
		return err
	}
	defer sweeping.Close()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	var errs []error
	for _, e := range entries {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), sessionPrefix) {
			continue
		}
		session := filepath.Join(dir, e.Name())
		lock, busy, err := lockFile(filepath.Join(session, ownerLock), false)
		if busy {
			continue
		}
		if err != nil {
			errs = append(errs, err)
			continue
		}
		errs = append(errs, os.RemoveAll(session))
		lock.Close()
	}
	return errors.Join(errs...)
}

// newSession makes a directory with a lock and an empty profile.
func (l Launcher) newSession() (session string, lock *os.File, err error) {
	dir, err := l.dir()
	if err != nil {
		return "", nil, err
	}
	if err := privateDir(dir); err != nil {
		return "", nil, err
	}
	sweeping, _, err := lockFile(filepath.Join(dir, sweepLock), true)
	if err != nil {
		return "", nil, err
	}
	defer sweeping.Close()
	if session, err = os.MkdirTemp(dir, sessionPrefix); err != nil { // 0700
		return "", nil, err
	}
	if lock, _, err = lockFile(filepath.Join(session, ownerLock), false); err == nil {
		// For people; the lock is what counts, as a PID can be another program's.
		_, _ = fmt.Fprintln(lock, os.Getpid())
		if err = os.Mkdir(filepath.Join(session, "profile"), 0o700); err == nil {
			return session, lock, nil
		}
		lock.Close()
	}
	return "", nil, errors.Join(err, os.RemoveAll(session))
}

// Launch starts a browser with a new, empty profile.
func (l Launcher) Launch(ctx context.Context) (*Browser, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	binary := l.Binary
	if binary == "" {
		var err error
		if binary, err = FindBrowser(); err != nil {
			return nil, err
		}
	}
	session, lock, err := l.newSession()
	if err != nil {
		return nil, fmt.Errorf("make a browser profile: %w", err)
	}
	profile := filepath.Join(session, "profile")
	abandon := func(err error) (*Browser, error) {
		return nil, errors.Join(err, os.RemoveAll(session), lock.Close())
	}
	theirIn, ourOut, err := os.Pipe()
	if err != nil {
		return abandon(err)
	}
	ourIn, theirOut, err := os.Pipe()
	if err != nil {
		theirIn.Close()
		ourOut.Close()
		return abandon(err)
	}
	cmd := exec.Command(binary, l.args(profile)...)
	cmd.Env = l.Env
	// Chrome reads commands from 3 and answers on 4. With 5 it holds the lock too,
	// so that no sweep deletes the profile of a browser that outlives a crash.
	cmd.ExtraFiles = []*os.File{theirIn, theirOut, lock}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	err = cmd.Start()
	theirIn.Close()
	theirOut.Close()
	if err != nil {
		ourIn.Close()
		ourOut.Close()
		return abandon(fmt.Errorf("start the browser: %w", err))
	}
	b := &Browser{Profile: profile, transport: newPipes(ourIn, ourOut), exited: make(chan struct{})}
	group := cmd.Process.Pid
	b.kill = func() { _ = unix.Kill(-group, unix.SIGKILL) }
	b.cleanup = func() error {
		defer lock.Close()
		// A helper that was just killed may still have written something.
		var err error
		for range 20 {
			if err = os.RemoveAll(session); err == nil {
				return nil
			}
			time.Sleep(50 * time.Millisecond)
		}
		return fmt.Errorf("delete the browser profile: %w", err)
	}
	go func() {
		_ = cmd.Wait()
		close(b.exited)
	}()
	return b, nil
}
