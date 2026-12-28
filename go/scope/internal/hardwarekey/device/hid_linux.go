// SPDX-License-Identifier: Apache-2.0

package device

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
)

// hidraw is a FIDO key on USB through the kernel's hidraw. systemd gives the person at
// the machine access to them (its fido_id udev rule).
type hidraw struct{ fd int }

func openHID() (*hidraw, error) {
	found := fidoDevices("/sys/class/hidraw")
	switch len(found) {
	case 0:
		return nil, hardwarekey.ErrNoDevice
	case 1:
	default:
		return nil, errSeveral
	}
	fd, err := unix.Open(found[0], unix.O_RDWR|unix.O_CLOEXEC, 0)
	if errors.Is(err, fs.ErrPermission) {
		return nil, hardwarekey.ErrNoPermission
	}
	if err != nil {
		return nil, hardwarekey.ErrRemoved
	}
	return &hidraw{fd}, nil
}

func fidoDevices(class string) (found []string) {
	entries, _ := os.ReadDir(class)
	for _, e := range entries {
		// The first usage page of the report descriptor is FIDO's (0xf1d0).
		d, err := os.ReadFile(filepath.Join(class, e.Name(), "device", "report_descriptor"))
		if err == nil && bytes.HasPrefix(d, []byte{0x06, 0xd0, 0xf1}) {
			found = append(found, filepath.Join("/dev", e.Name()))
		}
	}
	return found
}

func (h *hidraw) Close() { unix.Close(h.fd) }

func (h *hidraw) Write(report *hardwarekey.Report) error {
	// The first byte is the report number, which these keys don't use.
	var numbered [hardwarekey.ReportSize + 1]byte
	defer clear(numbered[:])
	copy(numbered[1:], report[:])
	n, err := unix.Write(h.fd, numbered[:])
	if err != nil || n != len(numbered) {
		return hardwarekey.ErrRemoved
	}
	return nil
}

func (h *hidraw) Read(report *hardwarekey.Report) (bool, error) {
	poll := []unix.PollFd{{Fd: int32(h.fd), Events: unix.POLLIN}}
	n, err := unix.Poll(poll, 100)
	if n == 0 || err == unix.EINTR {
		return false, nil
	}
	if err != nil {
		return false, hardwarekey.ErrRemoved
	}
	n, err = unix.Read(h.fd, report[:])
	if err == unix.EINTR || err == unix.EAGAIN {
		return false, nil
	}
	if err != nil || n != len(report) {
		return false, hardwarekey.ErrRemoved
	}
	return true, nil
}
