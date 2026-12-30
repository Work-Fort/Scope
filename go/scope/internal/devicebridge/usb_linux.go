// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	inTransferSize = 16 << 10 // a multiple of every packet size
	inTransfers    = 4
	// outTransferSize: the kernel needs memory in one piece for each request, so
	// a larger transfer goes in several. Only its last USB packet may be short.
	outTransferSize = 64 << 10
	abortTimeout    = 2 * time.Second
)

// Structures of <linux/usbdevice_fs.h>. Go lays out these fields as C does.
type (
	usbfsURB struct {
		kind, endpoint byte
		status         int32
		flags          uint32
		buffer         unsafe.Pointer
		bufferLength   int32
		actualLength   int32
		startFrame     int32
		packets        int32
		errorCount     int32
		signal         uint32
		context        uintptr
	}
	usbfsDisconnectClaim struct {
		iface, flags uint32
		driver       [256]byte
	}
)

const (
	urbBulk                     = 3
	disconnectClaimExceptDriver = 2

	iocNone, iocWrite, iocRead = 0, 1, 2
)

// ioc is _IOC of <asm-generic/ioctl.h>, for amd64, arm64 and most others.
func ioc(direction, number, size uintptr) uintptr {
	return direction<<30 | size<<16 | 'U'<<8 | number
}

var (
	ioctlSubmitURB        = ioc(iocRead, 10, unsafe.Sizeof(usbfsURB{}))
	ioctlDiscardURB       = ioc(iocNone, 11, 0)
	ioctlReapURBNoDelay   = ioc(iocWrite, 13, unsafe.Sizeof(uintptr(0)))
	ioctlReleaseInterface = ioc(iocRead, 16, 4)
	ioctlDisconnectClaim  = ioc(iocRead, 27, unsafe.Sizeof(usbfsDisconnectClaim{}))
)

func ioctl(fd int, request uintptr, arg unsafe.Pointer) error {
	for {
		_, _, errno := unix.Syscall(unix.SYS_IOCTL, uintptr(fd), request, uintptr(arg))
		switch errno {
		case 0:
			return nil
		case unix.EINTR:
			continue
		}
		return errno
	}
}

// USB is the phones on this computer's USB, through sysfs and usbfs.
type USB struct {
	sysfs, devfs, procfs string

	mu sync.Mutex
	// holders are the last searches of procfs, by device node.
	holders map[string]foundHolder
}

func NewUSB() *USB {
	return &USB{sysfs: "/sys/bus/usb/devices", devfs: "/dev/bus/usb", procfs: "/proc"}
}

// searchAgain is how long a search of procfs counts: held phones are checked
// every second, and a search reads every open file of the user's programs.
const searchAgain = 10 * time.Second

type foundHolder struct {
	Holder
	at time.Time
}

// sysDevice is a phone found in sysfs.
type sysDevice struct {
	usbDevice
	path     string
	bus      int
	adb      adbInterface
	complete bool
}

func (u *USB) scan() ([]sysDevice, error) {
	entries, err := os.ReadDir(u.sysfs)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil // a computer without USB
	}
	if err != nil {
		return nil, err
	}
	var out []sysDevice
	for _, e := range entries {
		if strings.Contains(e.Name(), ":") {
			continue // an interface
		}
		path := filepath.Join(u.sysfs, e.Name())
		text := func(name string) string {
			b, _ := os.ReadFile(filepath.Join(path, name))
			return strings.TrimSpace(string(b))
		}
		number := func(name string, base int) int {
			n, _ := strconv.ParseUint(text(name), base, 16)
			return int(n)
		}
		raw, err := os.ReadFile(filepath.Join(path, "descriptors"))
		if err != nil {
			continue // unplugged meanwhile
		}
		adb, ok, complete := findADB(raw, byte(number("bConfigurationValue", 10)))
		if !ok {
			continue
		}
		out = append(out, sysDevice{
			usbDevice: usbDevice{
				vendor: uint16(number("idVendor", 16)), product: uint16(number("idProduct", 16)),
				address: number("devnum", 10), serial: text("serial"), label: text("product"),
			},
			path: path, bus: number("busnum", 10), adb: adb, complete: complete,
		})
	}
	return out, nil
}

func (u *USB) find(id string) (sysDevice, error) {
	devices, err := u.scan()
	if err != nil {
		return sysDevice{}, err
	}
	for _, d := range devices {
		if d.local().LocalID == id {
			return d, nil
		}
	}
	return sysDevice{}, ErrNotAttached
}

func (u *USB) List() ([]LocalDevice, error) {
	devices, err := u.scan()
	if err != nil {
		return nil, err
	}
	out := make([]LocalDevice, 0, len(devices))
	for _, d := range devices {
		out = append(out, d.local())
	}
	slices.SortFunc(out, func(a, b LocalDevice) int { return strings.Compare(a.LocalID, b.LocalID) })
	return out, nil
}

// HeldByOther reads which driver has the interface, which disturbs nobody.
func (u *USB) HeldByOther(id string) (by Holder, held, known bool) {
	d, err := u.find(id)
	if err != nil {
		return Holder{}, false, false
	}
	held, known = claimedThroughUsbfs(d.path, d.adb.number)
	if held {
		return u.holder(u.node(d)), held, known
	}
	u.mu.Lock()
	delete(u.holders, u.node(d))
	u.mu.Unlock()
	return Holder{}, held, known
}

// node is the phone's device file.
func (u *USB) node(d sysDevice) string {
	return filepath.Join(u.devfs, fmt.Sprintf("%03d", d.bus), fmt.Sprintf("%03d", d.address))
}

// holder is findHolder, or its last answer while that is recent and still true.
func (u *USB) holder(node string) Holder {
	u.mu.Lock()
	defer u.mu.Unlock()
	last, ok := u.holders[node]
	if ok && time.Since(last.at) < searchAgain && (last.PID == 0 || u.hasOpen(last.PID, node)) {
		return last.Holder
	}
	if u.holders == nil {
		u.holders = map[string]foundHolder{}
	}
	by := u.findHolder(node)
	u.holders[node] = foundHolder{by, time.Now()}
	return by
}

// findHolder looks for the program that has the device file open. Programs of
// other users can't be read. The kernel doesn't tell which program claimed the
// ADB interface, and others may have the phone open for its files (MTP): adb goes
// first, and without it several programs are no answer.
func (u *USB) findHolder(node string) Holder {
	entries, err := os.ReadDir(u.procfs)
	if err != nil {
		return Holder{}
	}
	var found []Holder
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid == os.Getpid() || !u.hasOpen(pid, node) {
			continue
		}
		comm, _ := os.ReadFile(filepath.Join(u.procfs, e.Name(), "comm"))
		by := Holder{Name: strings.TrimSpace(string(comm)), PID: pid}
		if by.Name == "adb" {
			return by
		}
		found = append(found, by)
	}
	if len(found) != 1 || found[0].Name == "" {
		return Holder{}
	}
	return found[0]
}

func (u *USB) hasOpen(pid int, node string) bool {
	dir := filepath.Join(u.procfs, strconv.Itoa(pid), "fd")
	fds, _ := os.ReadDir(dir) // none if it has ended or isn't ours to read
	return slices.ContainsFunc(fds, func(fd fs.DirEntry) bool {
		file, err := os.Readlink(filepath.Join(dir, fd.Name()))
		return err == nil && file == node
	})
}

// nameHolder adds the program to an ErrHeld, if it can be found.
func (u *USB) nameHolder(err error, node string) error {
	if errors.Is(err, ErrHeld) {
		if by := u.holder(node); by != (Holder{}) {
			return &heldError{err, by}
		}
	}
	return err
}

func claimedThroughUsbfs(device string, iface byte) (held, known bool) {
	// <device>/<device>:<configuration>.<interface>/driver
	entries, err := os.ReadDir(device)
	if err != nil {
		return false, false
	}
	prefix, suffix := filepath.Base(device)+":", fmt.Sprintf(".%d", iface)
	for _, e := range entries {
		if !strings.HasPrefix(e.Name(), prefix) || !strings.HasSuffix(e.Name(), suffix) {
			continue
		}
		driver, err := os.Readlink(filepath.Join(device, e.Name(), "driver"))
		if errors.Is(err, fs.ErrNotExist) {
			return false, true // no driver: free
		}
		return filepath.Base(driver) == "usbfs", err == nil
	}
	return false, false
}

// usbError names the step that failed.
func usbError(step string, err error) error {
	switch {
	case errors.Is(err, unix.EBUSY):
		// Our own streams never get here twice (exclusive).
		err = fmt.Errorf("%w (%w)", ErrHeld, err)
	case errors.Is(err, unix.ENODEV), errors.Is(err, unix.ENOENT), errors.Is(err, unix.ENXIO):
		err = fmt.Errorf("%w (%w)", ErrNotAttached, err)
	}
	return fmt.Errorf("%s: %w", step, err)
}

func (u *USB) Open(ctx context.Context, id string) (Link, error) {
	d, err := u.find(id)
	if err != nil {
		return nil, err
	}
	if !d.complete {
		return nil, errors.New("ADB interface lacks bulk endpoints")
	}
	node := u.node(d)
	fd, err := unix.Open(node, unix.O_RDWR|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, u.nameHolder(usbError("open USB device", err), node)
	}
	// Takes the interface from a kernel driver, but not from another program.
	claim := usbfsDisconnectClaim{iface: uint32(d.adb.number), flags: disconnectClaimExceptDriver}
	copy(claim.driver[:], "usbfs")
	if err := ioctl(fd, ioctlDisconnectClaim, unsafe.Pointer(&claim)); err != nil {
		unix.Close(fd)
		return nil, u.nameHolder(usbError("claim ADB interface", err), node)
	}
	wake, err := unix.Eventfd(0, unix.EFD_CLOEXEC|unix.EFD_NONBLOCK)
	if err != nil {
		unix.Close(fd)
		return nil, fmt.Errorf("open USB device: %w", err)
	}
	// No clear-halt on purpose: some phones (Samsung) are reported to hang on it,
	// and the client's CNXN already resets the ADB session.
	pipes := newURBPipes(&usbfs{fd: fd, wakeFD: wake, iface: uint32(d.adb.number)}, d.adb)
	if ctx.Err() != nil {
		pipes.Abort()
		pipes.Close()
		return nil, ctx.Err()
	}
	return newUSBLink(pipes, d.adb), nil
}

// urbKernel is the part of usbfs that moves bytes; a fake in tests.
type urbKernel interface {
	submit(*usbfsURB) error
	discard(*usbfsURB) error
	// reap returns the address of a finished request, EAGAIN when there is none
	// and ENODEV when the phone is gone and there will be none.
	reap() (uintptr, error)
	// wait returns when there may be something to reap, after wake, or in time.
	wait(timeout time.Duration) error
	wake()
	close()
}

type usbfs struct {
	fd, wakeFD int
	iface      uint32
}

func (k *usbfs) submit(u *usbfsURB) error  { return ioctl(k.fd, ioctlSubmitURB, unsafe.Pointer(u)) }
func (k *usbfs) discard(u *usbfsURB) error { return ioctl(k.fd, ioctlDiscardURB, unsafe.Pointer(u)) }

func (k *usbfs) reap() (done uintptr, err error) {
	err = ioctl(k.fd, ioctlReapURBNoDelay, unsafe.Pointer(&done))
	return done, err
}

func (k *usbfs) wait(timeout time.Duration) error {
	ms := -1
	if timeout >= 0 {
		ms = int(timeout.Milliseconds()) + 1
	}
	// A finished request makes the device "writable".
	fds := []unix.PollFd{{Fd: int32(k.fd), Events: unix.POLLOUT}, {Fd: int32(k.wakeFD), Events: unix.POLLIN}}
	if _, err := unix.Poll(fds, ms); err != nil && err != unix.EINTR {
		return err
	}
	if fds[1].Revents != 0 {
		var b [8]byte
		_, _ = unix.Read(k.wakeFD, b[:])
	}
	return nil
}

func (k *usbfs) wake() {
	var b [8]byte
	binary.NativeEndian.PutUint64(b[:], 1)
	_, _ = unix.Write(k.wakeFD, b[:])
}

func (k *usbfs) close() {
	_ = ioctl(k.fd, ioctlReleaseInterface, unsafe.Pointer(&k.iface))
	unix.Close(k.fd) // cancels whatever is left
	unix.Close(k.wakeFD)
}

// request is one URB with its buffer. The kernel copies an OUT buffer when it is
// submitted, and writes to a request only while it is reaped; both stay pinned
// until then.
type request struct {
	urb  usbfsURB
	buf  []byte
	pin  runtime.Pinner
	done chan error
}

// urbPipes does transfers that can be cancelled: they are submitted, and one
// goroutine reaps them until the pipes are aborted and nothing is pending.
type urbPipes struct {
	kernel urbKernel
	adb    adbInterface
	reads  []*request // in the order submitted; used by Read only

	mu      sync.Mutex
	pending map[uintptr]*request
	aborted bool
	gone    error         // set before dead is closed
	dead    chan struct{} // the reaper has ended and the interface is free
}

func newURBPipes(kernel urbKernel, adb adbInterface) *urbPipes {
	p := &urbPipes{kernel: kernel, adb: adb, pending: map[uintptr]*request{}, dead: make(chan struct{})}
	go p.reapAll()
	return p
}

func (p *urbPipes) submit(endpoint byte, buf []byte) (*request, error) {
	r := &request{buf: buf, done: make(chan error, 1)}
	r.urb = usbfsURB{kind: urbBulk, endpoint: endpoint, bufferLength: int32(len(buf))}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.gone != nil {
		return nil, p.gone
	}
	if p.aborted {
		return nil, errCancelled
	}
	r.pin.Pin(r)
	if len(buf) > 0 {
		r.pin.Pin(&buf[0])
		r.urb.buffer = unsafe.Pointer(&buf[0])
	}
	if err := p.kernel.submit(&r.urb); err != nil {
		r.pin.Unpin()
		return nil, transferError(err)
	}
	p.pending[uintptr(unsafe.Pointer(&r.urb))] = r
	return r, nil
}

// transferError sorts an errno, of a call or of a finished request.
func transferError(err error) error {
	switch err {
	case unix.ENODEV, unix.ESHUTDOWN:
		return errDisconnected
	case unix.EPIPE:
		return errStalled
	case unix.ENOENT, unix.ECONNRESET:
		return errCancelled
	case unix.EPROTO, unix.EILSEQ, unix.EOVERFLOW, unix.ECOMM, unix.ETIME:
		return errFault
	}
	return err
}

func (p *urbPipes) reapAll() {
	var deadline time.Time
	why := errCancelled
loop:
	for {
		for {
			at, err := p.kernel.reap()
			if err == unix.EAGAIN {
				break
			}
			if err != nil {
				why = transferError(err)
				break loop
			}
			p.finish(at)
		}
		p.mu.Lock()
		aborted, pending := p.aborted, len(p.pending)
		p.mu.Unlock()
		timeout := time.Duration(-1)
		if aborted {
			if deadline.IsZero() {
				deadline = time.Now().Add(abortTimeout)
			}
			timeout = time.Until(deadline)
			if pending == 0 || timeout <= 0 {
				break
			}
		}
		if err := p.kernel.wait(timeout); err != nil {
			why = err
			break
		}
	}
	p.mu.Lock()
	p.gone = why
	// Under the lock, so that nobody submits to or discards from a closed (and
	// perhaps reused) descriptor.
	p.kernel.close()
	for at, r := range p.pending {
		delete(p.pending, at)
		r.pin.Unpin()
		r.done <- why
	}
	p.mu.Unlock()
	close(p.dead)
}

func (p *urbPipes) finish(at uintptr) {
	p.mu.Lock()
	r := p.pending[at]
	delete(p.pending, at)
	p.mu.Unlock()
	if r == nil {
		return
	}
	r.pin.Unpin()
	var err error
	if r.urb.status != 0 {
		err = transferError(unix.Errno(-r.urb.status))
	}
	r.done <- err
}

func (p *urbPipes) Read() ([]byte, error) {
	for len(p.reads) < inTransfers {
		r, err := p.submit(p.adb.in, make([]byte, inTransferSize))
		if err != nil {
			if len(p.reads) > 0 {
				break // what is on its way comes first; its end tells why
			}
			return nil, err
		}
		p.reads = append(p.reads, r)
	}
	r := p.reads[0]
	p.reads = p.reads[1:]
	if err := <-r.done; err != nil {
		return nil, err
	}
	return r.buf[:r.urb.actualLength], nil
}

func (p *urbPipes) Write(b []byte) error {
	for {
		n := min(len(b), outTransferSize)
		r, err := p.submit(p.adb.out, b[:n])
		if err != nil {
			return err
		}
		if err := <-r.done; err != nil {
			return err
		}
		if b = b[n:]; len(b) == 0 {
			return nil
		}
	}
}

func (p *urbPipes) Abort() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.aborted || p.gone != nil {
		return
	}
	p.aborted = true
	for _, r := range p.pending {
		// Fails for one that has just finished, which is reaped anyway.
		_ = p.kernel.discard(&r.urb)
	}
	p.kernel.wake()
}

func (p *urbPipes) Close() {
	p.Abort()
	<-p.dead
}
