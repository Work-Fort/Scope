// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

// The numbers a C compiler gives for <linux/usbdevice_fs.h> on 64-bit systems.
func TestUsbfsLayout(t *testing.T) {
	if unsafe.Sizeof(uintptr(0)) != 8 {
		t.Skip("64-bit numbers")
	}
	var u usbfsURB
	for name, c := range map[string][2]uintptr{
		"urb size":          {unsafe.Sizeof(u), 56},
		"endpoint":          {unsafe.Offsetof(u.endpoint), 1},
		"status":            {unsafe.Offsetof(u.status), 4},
		"flags":             {unsafe.Offsetof(u.flags), 8},
		"buffer":            {unsafe.Offsetof(u.buffer), 16},
		"buffer_length":     {unsafe.Offsetof(u.bufferLength), 24},
		"actual_length":     {unsafe.Offsetof(u.actualLength), 28},
		"start_frame":       {unsafe.Offsetof(u.startFrame), 32},
		"number_of_packets": {unsafe.Offsetof(u.packets), 36},
		"error_count":       {unsafe.Offsetof(u.errorCount), 40},
		"signr":             {unsafe.Offsetof(u.signal), 44},
		"usercontext":       {unsafe.Offsetof(u.context), 48},
		"disconnect_claim":  {unsafe.Sizeof(usbfsDisconnectClaim{}), 264},
		"SUBMITURB":         {ioctlSubmitURB, 0x8038550a},
		"DISCARDURB":        {ioctlDiscardURB, 0x550b},
		"REAPURBNDELAY":     {ioctlReapURBNoDelay, 0x4008550d},
		"RELEASEINTERFACE":  {ioctlReleaseInterface, 0x80045510},
		"DISCONNECT_CLAIM":  {ioctlDisconnectClaim, 0x8108551b},
	} {
		if c[0] != c[1] {
			t.Errorf("%s: %#x, not %#x", name, c[0], c[1])
		}
	}
}

// fakeKernel keeps the rules of usbfs: requests finish when the phone answers or
// they are discarded, and are only seen by reaping them.
type fakeKernel struct {
	mu       sync.Mutex
	pending  []*usbfsURB
	finished []*usbfsURB
	gone     bool
	// deaf ignores discards, like a broken controller.
	deaf   bool
	woken  chan struct{}
	closed chan struct{}
	sent   chan []byte
}

func newFakeKernel() *fakeKernel {
	return &fakeKernel{woken: make(chan struct{}, 1), closed: make(chan struct{}), sent: make(chan []byte, 64)}
}

func (k *fakeKernel) submit(u *usbfsURB) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	if k.gone {
		return unix.ENODEV
	}
	if u.endpoint&0x80 == 0 {
		k.sent <- bytes.Clone(unsafe.Slice((*byte)(u.buffer), u.bufferLength))
	}
	k.pending = append(k.pending, u)
	return nil
}

func (k *fakeKernel) end(u *usbfsURB, status unix.Errno, data string) {
	for i, p := range k.pending {
		if p == u {
			k.pending = append(k.pending[:i:i], k.pending[i+1:]...)
			u.status, u.actualLength = -int32(status), int32(len(data))
			if data != "" {
				copy(unsafe.Slice((*byte)(u.buffer), u.bufferLength), data)
			}
			k.finished = append(k.finished, u)
			k.wake()
			return
		}
	}
}

// answer finishes the oldest request of an endpoint, once there is one.
func (k *fakeKernel) answer(t *testing.T, endpoint byte, status unix.Errno, data string) {
	t.Helper()
	eventually(t, "a pending request", func() bool {
		k.mu.Lock()
		defer k.mu.Unlock()
		for _, u := range k.pending {
			if u.endpoint == endpoint {
				k.end(u, status, data)
				return true
			}
		}
		return false
	})
}

func (k *fakeKernel) discard(u *usbfsURB) error {
	k.mu.Lock()
	defer k.mu.Unlock()
	if !k.deaf {
		k.end(u, unix.ENOENT, "")
	}
	return nil
}

func (k *fakeKernel) reap() (uintptr, error) {
	k.mu.Lock()
	defer k.mu.Unlock()
	if len(k.finished) > 0 {
		u := k.finished[0]
		k.finished = k.finished[1:]
		return uintptr(unsafe.Pointer(u)), nil
	}
	if k.gone {
		return 0, unix.ENODEV
	}
	return 0, unix.EAGAIN
}

func (k *fakeKernel) wait(timeout time.Duration) error {
	var late <-chan time.Time
	if timeout >= 0 {
		late = time.After(timeout)
	}
	select {
	case <-k.woken:
	case <-late:
	}
	return nil
}

func (k *fakeKernel) wake() {
	select {
	case k.woken <- struct{}{}:
	default:
	}
}
func (k *fakeKernel) close() { close(k.closed) }

func TestURBsMoveBytesInOrder(t *testing.T) {
	k := newFakeKernel()
	p := newURBPipes(k, testADB)
	l := newUSBLink(p, testADB)
	for _, text := range []string{"one", "", "two", "three", "four", "five"} {
		k.answer(t, 0x81, 0, text)
		if text == "" {
			continue // empty transfers are dropped
		}
		if got := receive(t, l.Events(), "data"); string(got.Data) != text {
			t.Fatalf("got %q, want %q", got.Data, text)
		}
	}
	// More than one request takes at once goes in several.
	payload := bytes.Repeat([]byte("x"), outTransferSize+512)
	l.Write(t.Context(), packet("WRTE", payload))
	for _, want := range []int{24, outTransferSize, 512, 0} {
		if got := receive(t, k.sent, "request"); len(got) != want {
			t.Fatalf("%d bytes, not %d", len(got), want)
		}
		k.answer(t, 0x02, 0, "")
	}
	l.Close()
	receive(t, l.Released(), "release")
	receive(t, k.closed, "close")
	if len(k.pending) != 0 || len(p.pending) != 0 {
		t.Error("requests left")
	}
}

func TestURBsEndWithTheirCause(t *testing.T) {
	for name, c := range map[string]struct {
		fail func(*testing.T, *fakeKernel)
		want LinkEvent
	}{
		"stall": {func(t *testing.T, k *fakeKernel) { k.answer(t, 0x81, unix.EPIPE, "") },
			LinkEvent{Closed: Failed, Error: "USB read on endpoint 0x81 failed: endpoint stalled"}},
		"unplugged": {func(t *testing.T, k *fakeKernel) { k.answer(t, 0x81, unix.ESHUTDOWN, "") },
			LinkEvent{Closed: Unplugged, Error: "USB read on endpoint 0x81 failed: device disconnected"}},
		"gone without an answer": {func(_ *testing.T, k *fakeKernel) { k.mu.Lock(); k.gone = true; k.mu.Unlock(); k.wake() },
			LinkEvent{Closed: Unplugged, Error: "USB read on endpoint 0x81 failed: device disconnected"}},
	} {
		t.Run(name, func(t *testing.T) {
			k := newFakeKernel()
			l := newUSBLink(newURBPipes(k, testADB), testADB)
			c.fail(t, k)
			if got := receive(t, l.Events(), "end"); got.Closed != c.want.Closed || got.Error != c.want.Error {
				t.Errorf("got %+v", got)
			}
			receive(t, k.closed, "close")
		})
	}
}

func TestAWriteThePhoneNeverTakesIsCut(t *testing.T) {
	k := newFakeKernel()
	l := newUSBLink(newURBPipes(k, testADB), testADB)
	l.Write(t.Context(), packet("OKAY", nil))
	receive(t, k.sent, "request")
	start := time.Now()
	l.Close()
	receive(t, l.Released(), "release")
	if time.Since(start) > abortTimeout {
		t.Error("waited for the phone")
	}
}

func TestCloseDoesNotWaitForeverForUSB(t *testing.T) {
	k := newFakeKernel()
	k.deaf = true
	l := newUSBLink(newURBPipes(k, testADB), testADB)
	eventually(t, "reads", func() bool { k.mu.Lock(); defer k.mu.Unlock(); return len(k.pending) == inTransfers })
	l.Close()
	receive(t, l.Released(), "release")
	receive(t, k.closed, "close")
}

// The poll and the wake-up of the real thing, on a file that is no USB device.
func TestUsbfsCallsFailCleanly(t *testing.T) {
	fd, err := unix.Open("/dev/null", unix.O_RDWR|unix.O_CLOEXEC, 0)
	if err != nil {
		t.Skip(err)
	}
	wake, err := unix.Eventfd(0, unix.EFD_CLOEXEC|unix.EFD_NONBLOCK)
	if err != nil {
		t.Fatal(err)
	}
	p := newURBPipes(&usbfs{fd: fd, wakeFD: wake}, testADB)
	if _, err := p.Read(); err == nil {
		t.Error("read from no USB device")
	}
	p.Close()
}

func TestSysfs(t *testing.T) {
	root := t.TempDir()
	u := &USB{sysfs: filepath.Join(root, "sys"), devfs: filepath.Join(root, "dev")}
	if got, err := u.List(); err != nil || len(got) != 0 {
		t.Fatalf("a computer without USB: %v %v", got, err)
	}
	write := func(device string, files map[string]string) {
		for name, text := range files {
			path := filepath.Join(u.sysfs, device, name)
			if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	phone := func(serial string) map[string]string {
		return map[string]string{
			"descriptors": string(phoneDescriptors), "bConfigurationValue": "1\n", "idVendor": "18d1\n", "idProduct": "4ee7\n",
			"busnum": "1\n", "devnum": "12\n", "serial": serial + "\n", "product": "Pixel 5\n",
		}
	}
	write("1-4", phone("B"))
	write("1-2", phone(""))
	write("usb1", map[string]string{"descriptors": string(phoneDescriptors[:27]), "bConfigurationValue": "1\n"})
	got, err := u.List()
	if err != nil || len(got) != 2 || got[0].LocalID != "usb:18d1:4ee7@12" || got[1] != pixel("B") {
		t.Fatalf("%+v %v", got, err)
	}
	if d, err := u.find("usb:B"); err != nil || d.bus != 1 || d.address != 12 || d.adb.number != 1 {
		t.Fatalf("%+v %v", d, err)
	}

	for _, id := range []string{"usb:B", "usb:C"} { // no device node, no phone
		if _, err := u.Open(t.Context(), id); !errors.Is(err, ErrNotAttached) {
			t.Errorf("%s: %v", id, err)
		}
	}
	node := filepath.Join(u.devfs, "001", "012")
	_ = os.MkdirAll(filepath.Dir(node), 0o755)
	if err := os.WriteFile(node, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := u.Open(t.Context(), "usb:B"); err == nil {
		t.Error("claimed a plain file")
	}
}

func TestUSBErrors(t *testing.T) {
	for errno, want := range map[unix.Errno]error{
		unix.EBUSY: ErrHeld, unix.EACCES: fs.ErrPermission, unix.ENODEV: ErrNotAttached,
	} {
		if err := usbError("claim ADB interface", errno); !errors.Is(err, want) {
			t.Errorf("%v: %v", errno, err)
		}
	}
}

func TestUsbfsDriverMeansAProgramHasIt(t *testing.T) {
	device := filepath.Join(t.TempDir(), "1-4")
	bind := func(iface, driver string) {
		dir := filepath.Join(device, iface)
		_ = os.MkdirAll(dir, 0o755)
		_ = os.Remove(filepath.Join(dir, "driver"))
		if driver != "" {
			if err := os.Symlink("../../drivers/"+driver, filepath.Join(dir, "driver")); err != nil {
				t.Fatal(err)
			}
		}
	}
	want := func(wantHeld, wantKnown bool) {
		t.Helper()
		if held, known := claimedThroughUsbfs(device, 1); held != wantHeld || known != wantKnown {
			t.Fatalf("held %v, known %v", held, known)
		}
	}
	want(false, false)
	bind("1-4:1.0", "usbfs")
	bind("1-4:1.11", "usbfs")
	want(false, false)
	bind("1-4:1.1", "")
	want(false, true)
	bind("1-4:1.1", "usbfs")
	want(true, true)
	bind("1-4:1.1", "usb-storage")
	want(false, true)
}

// fakeProc is a procfs with the given programs.
type fakeProc struct {
	t    *testing.T
	root string
}

// run adds a program that has files open.
func (p fakeProc) run(pid, name string, files ...string) {
	p.t.Helper()
	fd := filepath.Join(p.root, pid, "fd")
	if err := os.MkdirAll(fd, 0o755); err != nil {
		p.t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(p.root, pid, "comm"), []byte(name+"\n"), 0o600); err != nil {
		p.t.Fatal(err)
	}
	for i, file := range files {
		if err := os.Symlink(file, filepath.Join(fd, strconv.Itoa(i))); err != nil {
			p.t.Fatal(err)
		}
	}
}

func (p fakeProc) end(pid string) {
	p.t.Helper()
	if err := os.RemoveAll(filepath.Join(p.root, pid)); err != nil {
		p.t.Fatal(err)
	}
}

func TestFindHolder(t *testing.T) {
	const node = "/dev/bus/usb/001/012"
	for name, c := range map[string]struct {
		programs func(fakeProc)
		want     Holder
	}{
		"adb": {func(p fakeProc) {
			p.run("7", "bash", "/dev/null")
			p.run("2034697", "adb", "/dev/null", "socket:[1]", node)
		}, Holder{"adb", 2034697}},
		"another phone": {func(p fakeProc) {
			p.run("7", "adb", "/dev/bus/usb/001/013", "/dev/bus/usb/002/012", node+" (deleted)")
		}, Holder{}},
		"only ourselves": {func(p fakeProc) { p.run(strconv.Itoa(os.Getpid()), "workfort", node) }, Holder{}},
		"ourselves too": {func(p fakeProc) {
			p.run(strconv.Itoa(os.Getpid()), "workfort", node)
			p.run("8", "scrcpy", node)
		}, Holder{"scrcpy", 8}},
		"not a program": {func(p fakeProc) { p.run("self", "adb", node); p.run("bus", "adb", node) }, Holder{}},
		"no name":       {func(p fakeProc) { p.run("7", "", node) }, Holder{}},
		// Without its fd folder it reads like a program of another user, also for root.
		"unreadable": {func(p fakeProc) {
			p.run("7", "adb")
			if err := os.Remove(filepath.Join(p.root, "7", "fd")); err != nil {
				p.t.Fatal(err)
			}
		}, Holder{}},
		"adb and a file manager": {func(p fakeProc) {
			p.run("7", "gvfsd-mtp", node)
			p.run("8", "adb", node)
		}, Holder{"adb", 8}},
		"several, none is adb": {func(p fakeProc) { p.run("7", "gvfsd-mtp", node); p.run("8", "scrcpy", node) }, Holder{}},
	} {
		t.Run(name, func(t *testing.T) {
			p := fakeProc{t, t.TempDir()}
			c.programs(p)
			if got := (&USB{procfs: p.root}).findHolder(node); got != c.want {
				t.Errorf("got %+v, want %+v", got, c.want)
			}
		})
	}
	if got := (&USB{procfs: filepath.Join(t.TempDir(), "none")}).findHolder(node); got != (Holder{}) {
		t.Errorf("without procfs: %+v", got)
	}
}

func TestHeldPhoneNamesTheProgram(t *testing.T) {
	root := t.TempDir()
	u := &USB{sysfs: filepath.Join(root, "sys"), devfs: "/dev/bus/usb", procfs: filepath.Join(root, "proc")}
	p := fakeProc{t, u.procfs}
	device := filepath.Join(u.sysfs, "1-4")
	iface := filepath.Join(device, "1-4:1.1")
	if err := os.MkdirAll(iface, 0o755); err != nil {
		t.Fatal(err)
	}
	for name, text := range map[string]string{
		"descriptors": string(phoneDescriptors), "bConfigurationValue": "1", "busnum": "1", "devnum": "12", "serial": "B",
	} {
		if err := os.WriteFile(filepath.Join(device, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	claim := func() {
		if err := os.Symlink("../../drivers/usbfs", filepath.Join(iface, "driver")); err != nil {
			t.Fatal(err)
		}
	}
	const node = "/dev/bus/usb/001/012"
	want := func(wantBy Holder, wantHeld bool) {
		t.Helper()
		if by, held, known := u.HeldByOther("usb:B"); by != wantBy || held != wantHeld || !known {
			t.Fatalf("by %+v, held %v, known %v", by, held, known)
		}
	}
	p.run("7", "adb", node)
	want(Holder{}, false) // open, but not claimed
	claim()
	want(Holder{"adb", 7}, true)

	// The next program is found at once, though the last search is recent.
	p.end("7")
	p.run("9", "adb", node)
	want(Holder{"adb", 9}, true)

	busy := usbError("claim ADB interface", unix.EBUSY)
	if got := openErrorText("usb:A", u.nameHolder(busy, node)); got != "adb (PID 9) is using this phone. Close it to share the phone." {
		t.Errorf("got %q", got)
	}
	if err := usbError("claim ADB interface", unix.EACCES); u.nameHolder(err, node) != err {
		t.Error("blamed a program for another error")
	}

	p.end("9")
	want(Holder{}, true)
	if got := openErrorText("usb:A", u.nameHolder(busy, node)); got != busyText {
		t.Errorf("got %q", got)
	}
	// Letting go forgets the search that found nobody.
	if err := os.Remove(filepath.Join(iface, "driver")); err != nil {
		t.Fatal(err)
	}
	want(Holder{}, false)
	p.run("10", "adb", node)
	claim()
	want(Holder{"adb", 10}, true)
}
