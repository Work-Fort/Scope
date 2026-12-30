// SPDX-License-Identifier: Apache-2.0

package serialbridge

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

// fakeKernel is the real one for a pseudo terminal, which has no control lines.
type fakeKernel struct {
	realKernel
	mu       sync.Mutex
	requests []uint
	hupcl    bool // the last setTermios left it on
	lines    int
	counts   ttyErrorCounts
	drains   int
}

func (k *fakeKernel) call(fd int, request uint) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.requests = append(k.requests, request)
	return k.realKernel.call(fd, request)
}

func (k *fakeKernel) getInt(fd int, request uint) (int, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if request == unix.TIOCMGET {
		return k.lines, nil
	}
	return k.realKernel.getInt(fd, request)
}

func (k *fakeKernel) setInt(_ int, request uint, value int) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	k.requests = append(k.requests, request)
	switch request {
	case unix.TIOCMBIS:
		k.lines |= value
	case unix.TIOCMBIC:
		k.lines &^= value
	default:
		return unix.EINVAL
	}
	return nil
}

func (k *fakeKernel) setTermios(fd int, t *unix.Termios, baud int) error {
	k.mu.Lock()
	k.hupcl = t.Cflag&unix.HUPCL != 0
	k.mu.Unlock()
	return k.realKernel.setTermios(fd, t, baud)
}

func (k *fakeKernel) drain(fd int) error {
	k.mu.Lock()
	k.drains++
	k.mu.Unlock()
	return k.realKernel.drain(fd)
}

func (k *fakeKernel) lineCounts(int) (ttyErrorCounts, bool) {
	k.mu.Lock()
	defer k.mu.Unlock()
	return k.counts, true
}

// lab is a computer with serial ports.
type lab struct {
	t      *testing.T
	root   string
	system *System
	kernel *fakeKernel
}

func newLab(t *testing.T) *lab {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	k := &fakeKernel{}
	l := &lab{t: t, root: root, kernel: k, system: &System{platform: platform{
		sysfs: filepath.Join(root, "sys/class/tty"), devfs: filepath.Join(root, "dev"), procfs: filepath.Join(root, "proc"), kernel: k}}}
	for _, dir := range []string{l.system.sysfs, l.system.devfs, l.system.procfs} {
		l.must(os.MkdirAll(dir, 0o755))
	}
	return l
}

func (l *lab) must(err error) {
	l.t.Helper()
	if err != nil {
		l.t.Fatal(err)
	}
}

func (l *lab) files(dir string, files map[string]string) {
	l.t.Helper()
	dir = filepath.Join(l.root, dir)
	l.must(os.MkdirAll(dir, 0o755))
	for name, text := range files {
		l.must(os.WriteFile(filepath.Join(dir, name), []byte(text+"\n"), 0o644))
	}
}

const controller = "sys/devices/pci0000:00/0000:00:14.0"

// plug adds a port of the device in a socket such as "1-2.3".
func (l *lab) plug(tty, socket string, iface, interfaces int, serial string) {
	l.t.Helper()
	hub := controller + "/usb1"
	l.files(hub, map[string]string{"idVendor": "1d6b", "idProduct": "0002", "version": " 2.00", "serial": "0000:00:14.0"})
	device := map[string]string{"idVendor": "10c4", "idProduct": "ea60", "busnum": "1", "devnum": "9", "bNumInterfaces": " " + strconv.Itoa(interfaces), "product": "Bridge"}
	if serial != "" {
		device["serial"] = serial
	}
	l.files(hub+"/"+socket, device)
	dir := hub + "/" + socket + "/" + socket + ":1." + strconv.Itoa(iface)
	l.files(dir, map[string]string{"bInterfaceNumber": "0" + strconv.Itoa(iface)})
	target := filepath.Join(l.root, dir)
	if strings.HasPrefix(tty, "ttyUSB") { // a usb-serial port is one directory deeper
		target = filepath.Join(target, tty)
		l.must(os.MkdirAll(target, 0o755))
	}
	class := filepath.Join(l.system.sysfs, tty)
	l.must(os.MkdirAll(class, 0o755))
	l.must(os.Symlink(target, filepath.Join(class, "device")))
}

// program adds a process with open files.
func (l *lab) program(pid int, name string, files ...string) {
	l.t.Helper()
	dir := filepath.Join(l.system.procfs, strconv.Itoa(pid))
	l.must(os.MkdirAll(filepath.Join(dir, "fd"), 0o755))
	if name != "" {
		l.must(os.WriteFile(filepath.Join(dir, "comm"), []byte(name+"\n"), 0o644))
	}
	for i, f := range files {
		l.must(os.Symlink(f, filepath.Join(dir, "fd", strconv.Itoa(i))))
	}
}

// pty makes a port of a pseudo terminal and returns the device's end.
func (l *lab) pty(tty string) (device *os.File, slave string) {
	l.t.Helper()
	fd, err := unix.Open("/dev/ptmx", unix.O_RDWR|unix.O_NOCTTY|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
	if err != nil {
		l.t.Skipf("no pseudo terminals: %v", err)
	}
	device = os.NewFile(uintptr(fd), "ptmx")
	l.t.Cleanup(func() { device.Close() })
	l.must(unix.IoctlSetPointerInt(fd, unix.TIOCSPTLCK, 0))
	n, err := unix.IoctlGetInt(fd, unix.TIOCGPTN)
	l.must(err)
	slave = "/dev/pts/" + strconv.Itoa(n)
	l.must(os.Symlink(slave, filepath.Join(l.system.devfs, tty)))
	return device, slave
}

// board is a lab with one port, and its ID.
func board(t *testing.T) (l *lab, device *os.File, id string) {
	l = newLab(t)
	l.plug("ttyUSB0", "1-2", 0, 1, "A5")
	device, _ = l.pty("ttyUSB0")
	return l, device, "10c4:ea60:A5"
}

func (l *lab) open(id string, cfg Config) Port {
	l.t.Helper()
	p, err := l.system.Open(l.t.Context(), id, cfg)
	l.must(err)
	l.t.Cleanup(func() { p.Close() })
	return p
}

func TestLinuxList(t *testing.T) {
	l := newLab(t)
	l.plug("ttyUSB0", "1-2", 0, 1, "A5")
	l.plug("ttyACM0", "1-3.4", 0, 2, "7C:DF")
	l.plug("ttyUSB1", "1-1", 0, 1, "")
	l.must(os.MkdirAll(filepath.Join(l.system.sysfs, "tty0"), 0o755))
	l.must(os.MkdirAll(filepath.Join(l.system.sysfs, "ttyUSB9"), 0o755)) // no USB device to be found
	ports, err := l.system.List()
	l.must(err)
	if len(ports) != 4 {
		t.Fatalf("%+v", ports)
	}
	acm, usb0, usb1, usb9 := ports[0], ports[1], ports[2], ports[3]
	if acm.ID != "10c4:ea60:7C:DF:if0" || !acm.Persistable || acm.PhysicalPortID != "port:0000:00:14.0:usb2.00:3.4:if0" {
		t.Errorf("%+v", acm)
	}
	want := PortInfo{ID: "10c4:ea60:A5", Persistable: true, PhysicalPortID: "port:0000:00:14.0:usb2.00:2", Name: "ttyUSB0",
		Path: filepath.Join(l.system.devfs, "ttyUSB0"), Label: "Bridge", USB: true, VendorID: 0x10c4, ProductID: 0xea60, Serial: "A5"}
	if usb0 != want {
		t.Errorf("%+v, want %+v", usb0, want)
	}
	if usb1.Persistable || usb1.PhysicalPortID != "port:0000:00:14.0:usb2.00:1" {
		t.Errorf("without a serial: %+v", usb1)
	}
	if usb9.Persistable || usb9.USB || usb9.PhysicalPortID != "" {
		t.Errorf("unknown: %+v", usb9)
	}
	l.system.sysfs = filepath.Join(l.root, "none")
	if ports, err := l.system.List(); err != nil || len(ports) != 0 {
		t.Errorf("without sysfs: %v, %v", ports, err)
	}
}

func TestLinuxHolder(t *testing.T) {
	const other, own = 1 << 28, 1 << 29 // beyond any real PID
	for name, c := range map[string]struct {
		programs func(l *lab, node string)
		want     Holder
		held     bool
	}{
		"nobody":       {func(l *lab, _ string) { l.program(other, "vim", "/etc/hosts") }, Holder{}, false},
		"a program":    {func(l *lab, node string) { l.program(other, "minicom", "/dev/null", node) }, Holder{"minicom", other}, true},
		"this program": {func(l *lab, node string) { l.program(os.Getpid(), "scope", node) }, Holder{}, false},
		"no name":      {func(l *lab, node string) { l.program(other, "", node) }, Holder{}, true},
		"one of two has a name": {func(l *lab, node string) {
			l.program(other, "", node)
			l.program(own, "screen", node)
		}, Holder{"screen", own}, true},
	} {
		t.Run(name, func(t *testing.T) {
			l, _, id := board(t)
			node, err := filepath.EvalSymlinks(filepath.Join(l.system.devfs, "ttyUSB0"))
			l.must(err)
			c.programs(l, node)
			if by, held := l.system.HeldByOther(id); by != c.want || held != c.held {
				t.Errorf("%+v, %v", by, held)
			}
			_, err = l.system.Open(t.Context(), id, Config{})
			if errors.Is(err, ErrHeld) != c.held {
				t.Fatalf("open: %v", err)
			}
			byName := "minicom (PID " + strconv.Itoa(other) + ")"
			if name == "a program" && !strings.HasSuffix(err.Error(), byName) {
				t.Errorf("%q doesn't name %q", err, byName)
			}
			if c.held && len(l.kernel.requests) != 0 {
				t.Error("the other program's port was touched")
			}
		})
	}
}

// A real process, through the real /proc.
func TestLinuxHolderProcess(t *testing.T) {
	l, _, id := board(t)
	l.system.procfs = "/proc"
	slave, err := os.OpenFile(filepath.Join(l.system.devfs, "ttyUSB0"), os.O_RDWR|unix.O_NOCTTY, 0)
	l.must(err)
	c := exec.Command("sleep", "60")
	c.Stdin = slave
	l.must(c.Start())
	defer func() {
		_ = c.Process.Kill()
		_ = c.Wait()
	}()
	slave.Close()
	_, err = l.system.Open(t.Context(), id, Config{})
	held, ok := errors.AsType[*HeldError](err)
	if !ok || held.By.PID != c.Process.Pid || held.By.Name == "" {
		t.Errorf("%v, want PID %d", err, c.Process.Pid)
	}
}

func TestLinuxLocked(t *testing.T) {
	l, _, id := board(t)
	f, err := os.OpenFile(filepath.Join(l.system.devfs, "ttyUSB0"), os.O_RDWR|unix.O_NOCTTY, 0)
	l.must(err)
	l.must(unix.Flock(int(f.Fd()), unix.LOCK_EX))
	if _, err := l.system.Open(t.Context(), id, Config{}); !errors.Is(err, ErrHeld) {
		t.Errorf("locked by a program that can't be read: %v", err)
	}
	f.Close() // a refused open must not leave its own claim
	l.open(id, Config{})
	if err := ttyError("open", unix.EBUSY); !errors.Is(err, ErrHeld) {
		t.Errorf("EBUSY: %v", err)
	}
}

func TestLinuxOpenLeavesControlLines(t *testing.T) {
	for _, lines := range []int{0, unix.TIOCM_DTR, unix.TIOCM_RTS, unix.TIOCM_DTR | unix.TIOCM_RTS} {
		l, _, id := board(t)
		l.kernel.lines = lines
		p := l.open(id, Config{Baud: 921600, DataBits: 8})
		// All that changes something, besides termios.
		if !slices.Equal(l.kernel.requests, []uint{unix.TIOCEXCL}) {
			t.Errorf("requests: %#x", l.kernel.requests)
		}
		if l.kernel.hupcl {
			t.Error("closing would drop DTR and RTS")
		}
		l.must(p.Configure(Config{Baud: 9600, DataBits: 8}))
		l.must(p.Close())
		if l.kernel.lines != lines || !slices.Equal(l.kernel.requests, []uint{unix.TIOCEXCL, unix.TIOCNXCL}) {
			t.Errorf("lines were %#x, are %#x; requests %#x", lines, l.kernel.lines, l.kernel.requests)
		}
	}
}

func TestLinuxPort(t *testing.T) {
	l, device, id := board(t)
	p := l.open(id, Config{})
	if p.Config() != DefaultConfig {
		t.Errorf("%+v", p.Config())
	}
	if _, err := l.system.Open(t.Context(), id, Config{}); !errors.Is(err, ErrInUse) {
		t.Errorf("second open: %v", err)
	}
	all := make([]byte, 256)
	for i := range all {
		all[i] = byte(i)
	}
	got := make([]byte, 256)
	_, err := device.Write(all)
	l.must(err)
	if _, err := io.ReadFull(p, got); err != nil || !bytes.Equal(got, all) {
		t.Errorf("from the device: %x, %v", got, err)
	}
	_, err = p.Write(all)
	l.must(err)
	if _, err := io.ReadFull(device, got); err != nil || !bytes.Equal(got, all) {
		t.Errorf("to the device: %x, %v", got, err)
	}

	l.must(p.Configure(Config{Baud: 74880, DataBits: 8, StopBits: TwoStopBits})) // no Bxxx rate
	if c := p.Config(); c.Baud != 74880 || c.StopBits != TwoStopBits {
		t.Errorf("%+v", c)
	}
	was := p.Config()
	// A pseudo terminal has 8 data bits only, and leaves out the rest silently.
	for _, c := range []Config{{Baud: 9600, DataBits: 7}, {Baud: 9600, DataBits: 9}, {DataBits: 8}, {Baud: 9600, DataBits: 8, StopBits: OnePointFiveStopBits}} {
		if err := p.Configure(c); !errors.Is(err, ErrUnsupported) {
			t.Errorf("%+v: %v", c, err)
		}
	}
	if p.Config() != was {
		t.Errorf("after refusals: %+v", p.Config())
	}

	l.must(p.SetDTR(true))
	l.must(p.SetRTS(true))
	l.must(p.SetDTR(false))
	if dtr, rts, err := p.Outputs(); dtr || !rts || err != nil {
		t.Errorf("%v %v %v", dtr, rts, err)
	}
	l.kernel.mu.Lock()
	l.kernel.lines |= unix.TIOCM_CTS | unix.TIOCM_CD
	l.kernel.counts.framing++
	l.kernel.mu.Unlock()
	if m, err := p.ModemStatus(); m != (ModemStatus{CTS: true, DCD: true}) || err != nil {
		t.Errorf("%+v, %v", m, err)
	}
	for _, want := range []LineErrors{{Framing: true}, {}} {
		if e, err := p.LineErrors(); e != want || err != nil {
			t.Errorf("%+v, %v; want %+v", e, err, want)
		}
	}

	_, err = device.Write([]byte("old"))
	l.must(err)
	l.must(p.Purge(true, false))
	_, err = device.Write([]byte("new"))
	l.must(err)
	if n, err := p.Read(got); string(got[:n]) != "new" || err != nil {
		t.Errorf("after a purge: %q, %v", got[:n], err)
	}
}

func TestLinuxCloseAndUnplug(t *testing.T) {
	l, device, id := board(t)
	read := func(p Port) chan error {
		out := make(chan error, 1)
		go func() {
			_, err := p.Read(make([]byte, 1))
			out <- err
		}()
		time.Sleep(20 * time.Millisecond)
		return out
	}
	expect := func(what string, got chan error, want error) {
		t.Helper()
		select {
		case err := <-got:
			if !errors.Is(err, want) {
				t.Errorf("%s: %v", what, err)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("%s: still waiting", what)
		}
	}
	p := l.open(id, Config{})
	l.must(p.SetBreak(true))
	waiting := read(p)
	blocked := make(chan error, 1)
	go func() {
		_, err := p.Write(make([]byte, 1<<20)) // more than fits, and nobody reads
		blocked <- err
	}()
	time.Sleep(20 * time.Millisecond)
	l.must(p.Close())
	expect("read while closing", waiting, ErrClosed)
	expect("write while closing", blocked, ErrClosed)
	if !slices.Contains(l.kernel.requests, unix.TIOCCBRK) {
		t.Errorf("the break goes on: %#x", l.kernel.requests)
	}
	if err := p.SetDTR(true); !errors.Is(err, ErrClosed) {
		t.Errorf("after closing: %v", err)
	}
	l.must(p.Close())

	p = l.open(id, Config{})
	waiting = read(p)
	device.Close()
	expect("read while unplugged", waiting, ErrNotAttached)
	if _, err := p.Write([]byte("x")); !errors.Is(err, ErrNotAttached) {
		t.Errorf("write after unplugging: %v", err)
	}
	p.Close()
	if _, err := l.system.Open(t.Context(), id, Config{}); !errors.Is(err, ErrNotAttached) {
		t.Errorf("open after unplugging: %v", err)
	}
	if _, err := l.system.Open(t.Context(), "", Config{}); !errors.Is(err, ErrNotAttached) {
		t.Errorf("no ID: %v", err)
	}
}

func TestLinuxOpenBySocket(t *testing.T) {
	l := newLab(t)
	l.plug("ttyUSB0", "1-2", 0, 1, "")
	l.pty("ttyUSB0")
	l.open("port:0000:00:14.0:usb2.00:2", Config{}).Close()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := l.system.Open(ctx, "port:0000:00:14.0:usb2.00:2", Config{}); !errors.Is(err, context.Canceled) {
		t.Errorf("cancelled: %v", err)
	}
}

func TestLinuxServe(t *testing.T) {
	l, device, id := board(t)
	c, done := serve(t, l.open(id, Config{}))
	c.send([]byte{0x00, telnetIAC, telnetIAC, 0x0d, 0x0a})
	got := make([]byte, 4)
	if _, err := io.ReadFull(device, got); err != nil || !bytes.Equal(got, []byte{0, 255, 13, 10}) {
		t.Errorf("to the device: %x, %v", got, err)
	}
	_, err := device.Write([]byte{255, 0, 13})
	l.must(err)
	c.wantData([]byte{255, 0, 13})
	device.Close()
	wantEnd(t, done, ErrNotAttached)
	l.kernel.mu.Lock()
	defer l.kernel.mu.Unlock()
	if !slices.Equal(l.kernel.requests, []uint{unix.TIOCEXCL, unix.TIOCNXCL}) {
		t.Errorf("requests that no client made: %#x", l.kernel.requests)
	}
}
