// SPDX-License-Identifier: Apache-2.0

package update

import (
	"errors"
	"log/slog"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop"
)

// binary is the running program: its path, and the file that was there. A package
// upgrade puts another file at the path while the old program goes on running.
type binary struct {
	path string
	id   fileID
}

func currentBinary() *binary {
	path, err := os.Executable()
	if err != nil {
		return nil
	}
	info, err := os.Stat(runningFile(path))
	if err != nil {
		return nil
	}
	id, ok := idOf(info)
	if !ok {
		return nil
	}
	return &binary{path, id}
}

// replaced: another program, which this user can start, is at the path now. No
// usable file (an uninstall, or an upgrade under way) is no update.
func (b *binary) replaced() bool {
	if b == nil {
		return false
	}
	info, err := os.Stat(b.path)
	if err != nil || !info.Mode().IsRegular() || !canRun(b.path) {
		return false
	}
	id, ok := idOf(info)
	return ok && id != b.id
}

// Launch is how this process was started.
type Launch struct {
	binary *binary // nil: never updated
	args   []string
	env    []string

	mu         sync.Mutex // changes are reported in order
	updated    bool
	restarting atomic.Bool
	show       atomic.Bool
}

// Record notes how this process was started. Call it first in main, before
// anything changes the environment. dev: a developer's build, which every
// rebuild replaces.
func Record(dev bool) *Launch {
	reapInherited()
	l := &Launch{args: slices.Clone(os.Args[1:]), env: os.Environ()}
	if !dev {
		l.binary = currentBinary()
	}
	return l
}

// command starts the program on disk as this one was started.
func (l *Launch) command() *exec.Cmd {
	if l.binary == nil {
		return nil
	}
	var args []string
	for _, a := range l.args {
		if a != desktop.ShowFlag {
			args = append(args, a)
		}
	}
	if desktop.LaunchedInBackground(l.args) && l.show.Load() {
		args = append(args, desktop.ShowFlag)
	}
	cmd := exec.Command(l.binary.path, args...)
	cmd.Env = []string{} // not nil, which would mean this process's
	for _, e := range l.env {
		// The launcher's tokens work once.
		if !strings.HasPrefix(e, "DESKTOP_STARTUP_ID=") && !strings.HasPrefix(e, "XDG_ACTIVATION_TOKEN=") {
			cmd.Env = append(cmd.Env, e)
		}
	}
	return cmd
}

// CheckBinary looks at the program on disk soon. Call it when the main window is
// shown or focused; any thread.
func (u *Updater) CheckBinary() { go u.refreshBinary() }

func (u *Updater) refreshBinary() bool {
	l := u.o.Launch
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.binary.replaced()
	if now != l.updated {
		l.updated = now
		slog.Info("WorkFort's program on disk was replaced", "updated", now)
		if u.o.RestartEntry != nil {
			u.o.RestartEntry(now)
		}
		u.o.Emit(binaryEvent, now)
	}
	return now
}

// Restart quits WorkFort to start the program on disk. Without another one there
// it is refused, and WorkFort goes on.
func (u *Updater) Restart() error {
	l := u.o.Launch
	if !l.binary.replaced() {
		return errors.New("There is no updated WorkFort to restart into") // the page shows it
	}
	l.show.Store(u.o.Visible())
	l.restarting.Store(true)
	slog.Info("restarting into the updated program")
	u.o.Quit()
	return nil
}

// Restarting: WorkFort quits to start again, so what a quit stops (Local
// WorkFort) may go on.
func (u *Updater) Restarting() bool { return u.o.Launch.restarting.Load() }

// Relaunch starts the program on disk. Call it last, if Restarting, after
// Instance.Close and Desktop.StopTray. On Linux it doesn't return unless it fails:
// the new program keeps the process ID, as systemd ends a service with its main
// process. Elsewhere the caller exits. After an error exit with a failure, so that
// a service is started again.
func (u *Updater) Relaunch() error {
	cmd := u.o.Launch.command()
	if cmd == nil {
		return errors.New("there is no program to start")
	}
	return replaceProcess(cmd)
}
