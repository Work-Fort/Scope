// SPDX-License-Identifier: Apache-2.0

package serialbridge

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"unsafe"

	"golang.org/x/sys/unix"
)

type platform struct {
	sysfs, devfs, procfs string
	kernel               ttyKernel
}

func newPlatform() platform {
	return platform{sysfs: "/sys/class/tty", devfs: "/dev", procfs: "/proc", kernel: realKernel{}}
}

func (p platform) scan() ([]attached, error) {
	entries, err := os.ReadDir(p.sysfs)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []attached
	for _, e := range entries {
		name := e.Name()
		if !strings.HasPrefix(name, "ttyUSB") && !strings.HasPrefix(name, "ttyACM") {
			continue
		}
		a := attached{name: name, path: filepath.Join(p.devfs, name), iface: -1}
		device, err := filepath.EvalSymlinks(filepath.Join(p.sysfs, name, "device"))
		if errors.Is(err, fs.ErrNotExist) {
			if _, err := os.Stat(filepath.Join(p.sysfs, name)); err != nil {
				continue // unplugged meanwhile
			}
		}
		if err == nil {
			a.describe(device)
		}
		out = append(out, a)
	}
	return out, nil
}

// describe walks up from the tty's device through its USB interface and device
// to the root hub and the controller.
func (a *attached) describe(dir string) {
	iface := -1
	var ports string
	for ; dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
		text := func(name string) string {
			b, _ := os.ReadFile(filepath.Join(dir, name))
			return strings.TrimSpace(string(b))
		}
		number := func(name string, base int) int {
			n, err := strconv.ParseUint(text(name), base, 16)
			if err != nil {
				return -1
			}
			return int(n)
		}
		if n := number("bInterfaceNumber", 16); n >= 0 && !a.usb {
			iface = n
			continue
		}
		vendor := number("idVendor", 16)
		if vendor < 0 {
			continue
		}
		if !a.usb {
			a.usb = true
			a.vendor, a.product = uint16(vendor), uint16(max(number("idProduct", 16), 0))
			a.serial, a.label = text("serial"), text("product")
			a.attachment = text("busnum") + "-" + text("devnum")
			if number("bNumInterfaces", 10) > 1 {
				a.iface = iface
			}
			// "1-2.3" is socket 2.3 of bus 1. Buses are numbered as they are found,
			// so the controller's name stands for the bus.
			_, ports, _ = strings.Cut(filepath.Base(dir), "-")
		}
		if strings.HasPrefix(filepath.Base(dir), "usb") {
			// A controller has one root hub for each generation of USB.
			if ports != "" {
				a.socket = filepath.Base(filepath.Dir(dir)) + ":usb" + text("version") + ":" + ports
			}
			return
		}
	}
}

// holder looks for a program that has the port open. Programs of other users
// can't be read.
func (p platform) holder(path string) (by Holder, held bool) {
	nodes := []string{path}
	if real, err := filepath.EvalSymlinks(path); err == nil && real != path {
		nodes = append(nodes, real)
	}
	entries, _ := os.ReadDir(p.procfs)
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid == os.Getpid() || !p.hasOpen(e.Name(), nodes) {
			continue
		}
		held = true
		comm, _ := os.ReadFile(filepath.Join(p.procfs, e.Name(), "comm"))
		if name := strings.TrimSpace(string(comm)); name != "" {
			return Holder{Name: name, PID: pid}, true
		}
	}
	return Holder{}, held
}

func (p platform) hasOpen(pid string, nodes []string) bool {
	dir := filepath.Join(p.procfs, pid, "fd")
	fds, _ := os.ReadDir(dir) // none if it has ended or isn't ours to read
	return slices.ContainsFunc(fds, func(fd fs.DirEntry) bool {
		file, err := os.Readlink(filepath.Join(dir, fd.Name()))
		return err == nil && slices.Contains(nodes, file)
	})
}

const (
	getTermios   = unix.TCGETS2
	controlFlags = unix.CSIZE | unix.PARENB | unix.PARODD | unix.CMSPAR | unix.CSTOPB | unix.CRTSCTS
)

func markParity(t *unix.Termios) error {
	t.Cflag |= unix.CMSPAR
	return nil
}

// setBaud takes any rate, through termios2.
func setBaud(t *unix.Termios, baud int) {
	t.Cflag = t.Cflag&^(unix.CBAUD|unix.CBAUD<<unix.IBSHIFT) | unix.BOTHER
	t.Ispeed, t.Ospeed = uint32(baud), uint32(baud)
}

func (realKernel) setTermios(fd int, t *unix.Termios, _ int) error {
	return unix.IoctlSetTermios(fd, unix.TCSETS2, t)
}

func (realKernel) flush(fd int, rx, tx bool) error {
	queue := unix.TCIOFLUSH
	if !tx {
		queue = unix.TCIFLUSH
	} else if !rx {
		queue = unix.TCOFLUSH
	}
	return unix.IoctlSetInt(fd, unix.TCFLSH, queue)
}

func (realKernel) drain(fd int) error { return unix.IoctlSetInt(fd, unix.TCSBRK, 1) }

// lineCounts is serial_icounter_struct of <linux/serial.h>.
type lineCounts struct {
	cts, dsr, rng, dcd, rx, tx             int32
	frame, overrun, parity, brk, bufferOvr int32
	_                                      [9]int32
}

func (realKernel) lineCounts(fd int) (c ttyErrorCounts, ok bool) {
	var raw lineCounts
	if _, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), unix.TIOCGICOUNT, uintptr(unsafe.Pointer(&raw))); errno != 0 {
		return c, false // many drivers don't count
	}
	return ttyErrorCounts{raw.brk, raw.frame, raw.parity, raw.overrun + raw.bufferOvr}, true
}

// wait returns when fd is ready, has failed or was hung up, or when wake is
// readable.
func wait(fd, wake int, write bool) error {
	events := int16(unix.POLLIN)
	if write {
		events = unix.POLLOUT
	}
	_, err := unix.Poll([]unix.PollFd{{Fd: int32(fd), Events: events}, {Fd: int32(wake), Events: unix.POLLIN}}, -1)
	return err
}
