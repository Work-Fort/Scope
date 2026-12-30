// SPDX-License-Identifier: Apache-2.0

package serialbridge

import (
	"bytes"
	"context"
	"fmt"
	"os/exec"
	"path/filepath"
	"slices"
	"time"

	"golang.org/x/sys/unix"
)

type platform struct {
	devfs  string
	ioreg  func() ([]byte, error)
	kernel ttyKernel
}

func newPlatform() platform {
	return platform{devfs: "/dev", ioreg: runIoreg, kernel: realKernel{}}
}

func runIoreg() ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, "/usr/sbin/ioreg", "-a", "-l", "-r", "-c", "IOUSBHostDevice").Output()
}

func (p platform) scan() ([]attached, error) {
	paths, err := filepath.Glob(filepath.Join(p.devfs, "cu.*"))
	if err != nil {
		return nil, err
	}
	var known map[string]attached
	if len(paths) > 0 {
		// Without it, the ports are there but have no identity.
		if raw, err := p.ioreg(); err == nil {
			known, _ = macPorts(bytes.NewReader(raw))
		}
	}
	var out []attached
	for _, path := range paths {
		name := filepath.Base(path)
		if slices.Contains([]string{"cu.Bluetooth-Incoming-Port", "cu.debug-console", "cu.wlan-debug"}, name) {
			continue // the system's own
		}
		a, ok := known[path]
		if !ok {
			a.iface = -1
		}
		a.name, a.path = name, path
		out = append(out, a)
	}
	return out, nil
}

func (platform) holder(string) (Holder, bool) { return Holder{}, false }

const (
	getTermios   = unix.TIOCGETA
	controlFlags = unix.CSIZE | unix.PARENB | unix.PARODD | unix.CSTOPB | unix.CRTSCTS

	// setSpeed is IOSSIOSPEED of <IOKit/serial/ioss.h>: _IOW('T', 2, speed_t).
	setSpeed = 0x80085402
)

func markParity(*unix.Termios) error { return fmt.Errorf("parity: %w", ErrUnsupported) }

func setBaud(t *unix.Termios, baud int) { t.Ispeed, t.Ospeed = uint64(baud), uint64(baud) }

// termiosRates are the rates that TIOCSETA takes on every driver.
var termiosRates = []int{50, 75, 110, 134, 150, 200, 300, 600, 1200, 1800, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400}

func (realKernel) setTermios(fd int, t *unix.Termios, baud int) error {
	if baud == 0 || slices.Contains(termiosRates, baud) {
		return unix.IoctlSetTermios(fd, unix.TIOCSETA, t)
	}
	standard := *t
	setBaud(&standard, 9600)
	if err := unix.IoctlSetTermios(fd, unix.TIOCSETA, &standard); err != nil {
		return err
	}
	// The kernel reads a speed_t, 8 bytes; Iflag is the first 8 of the structure.
	return unix.IoctlSetTermios(fd, setSpeed, &unix.Termios{Iflag: uint64(baud)})
}

func (realKernel) flush(fd int, rx, tx bool) error {
	queues := 0
	if rx {
		queues |= 1 // FREAD
	}
	if tx {
		queues |= 2 // FWRITE
	}
	return unix.IoctlSetPointerInt(fd, unix.TIOCFLUSH, queues)
}

func (realKernel) drain(fd int) error { return unix.IoctlSetInt(fd, unix.TIOCDRAIN, 0) }

// lineCounts: macOS doesn't tell.
func (realKernel) lineCounts(int) (ttyErrorCounts, bool) { return ttyErrorCounts{}, false }

// wait returns when fd is ready, has failed or was hung up, or when wake is
// readable. It uses select, since poll on macOS doesn't support devices.
func wait(fd, wake int, write bool) error {
	if max(fd, wake) >= unix.FD_SETSIZE {
		return unix.EMFILE
	}
	var r, w unix.FdSet
	r.Set(wake)
	if write {
		w.Set(fd)
	} else {
		r.Set(fd)
	}
	_, err := unix.Select(max(fd, wake)+1, &r, &w, nil, nil)
	return err
}
