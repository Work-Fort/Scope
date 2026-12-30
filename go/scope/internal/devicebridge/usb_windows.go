// SPDX-License-Identifier: Apache-2.0

package devicebridge

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"slices"
	"strings"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	inTransferSize = 16 << 10
	abortTimeoutMS = 2000
	pipeBulk       = 2
	// deviceInterfacePresent is CM_GET_DEVICE_INTERFACE_LIST_PRESENT.
	deviceInterfacePresent = 0
)

var (
	// adbClass is the interface class of Google's and Microsoft's ADB drivers,
	// which adb itself looks for.
	adbClass = windows.GUID{Data1: 0xf72fe0d4, Data2: 0xcbcb, Data3: 0x407d, Data4: [8]byte{0x88, 0x14, 0x9e, 0xd6, 0x73, 0xd0, 0xdd, 0x6b}}

	// Device properties: the name the device gives itself, and its port.
	keyName    = propertyKey{windows.GUID{Data1: 0x540b947e, Data2: 0x8b40, Data3: 0x45bc, Data4: [8]byte{0xa8, 0xa2, 0x6a, 0x0b, 0x89, 0x4c, 0xbd, 0xa2}}, 4}
	keyAddress = propertyKey{windows.GUID{Data1: 0xa45c254e, Data2: 0xdf1c, Data3: 0x4efd, Data4: [8]byte{0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0}}, 30}

	cfgmgr           = windows.NewLazySystemDLL("cfgmgr32.dll")
	procLocate       = cfgmgr.NewProc("CM_Locate_DevNodeW")
	procParent       = cfgmgr.NewProc("CM_Get_Parent")
	procDeviceID     = cfgmgr.NewProc("CM_Get_Device_IDW")
	procNodeProperty = cfgmgr.NewProc("CM_Get_DevNode_PropertyW")

	winusb             = windows.NewLazySystemDLL("winusb.dll")
	procInitialize     = winusb.NewProc("WinUsb_Initialize")
	procFree           = winusb.NewProc("WinUsb_Free")
	procQueryInterface = winusb.NewProc("WinUsb_QueryInterfaceSettings")
	procQueryPipe      = winusb.NewProc("WinUsb_QueryPipe")
	procReadPipe       = winusb.NewProc("WinUsb_ReadPipe")
	procWritePipe      = winusb.NewProc("WinUsb_WritePipe")
	procAbortPipe      = winusb.NewProc("WinUsb_AbortPipe")
	procResult         = winusb.NewProc("WinUsb_GetOverlappedResult")
)

type propertyKey struct {
	set windows.GUID
	id  uint32
}

// pipeInformation is WINUSB_PIPE_INFORMATION.
type pipeInformation struct {
	kind      int32
	id        byte
	maxPacket uint16
	interval  byte
}

// The size a C compiler gives it.
var _ = [12]byte([unsafe.Sizeof(pipeInformation{})]byte{})

// USB is the phones on this computer's USB that Windows gave its WinUSB driver.
type USB struct{}

func NewUSB() *USB { return &USB{} }

func property(node uint32, key *propertyKey, buf []byte) []byte {
	var kind uint32
	size := uint32(len(buf))
	if r, _, _ := procNodeProperty.Call(uintptr(node), uintptr(unsafe.Pointer(key)), uintptr(unsafe.Pointer(&kind)),
		uintptr(unsafe.Pointer(&buf[0])), uintptr(unsafe.Pointer(&size)), 0); r != 0 {
		return nil
	}
	return buf[:size]
}

func describe(path string) (d usbDevice, ok bool) {
	id, ok := windowsInstance(path)
	if !ok {
		return d, false
	}
	name, err := windows.UTF16PtrFromString(id)
	if err != nil {
		return d, false
	}
	var node uint32
	if r, _, _ := procLocate.Call(uintptr(unsafe.Pointer(&node)), uintptr(unsafe.Pointer(name)), 0); r != 0 {
		return d, false // unplugged meanwhile
	}
	if partOfDevice(id) {
		var buf [201]uint16 // MAX_DEVICE_ID_LEN and a zero
		if r, _, _ := procParent.Call(uintptr(unsafe.Pointer(&node)), uintptr(node), 0); r != 0 {
			return d, false
		}
		if r, _, _ := procDeviceID.Call(uintptr(node), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), 0); r != 0 {
			return d, false
		}
		id = windows.UTF16ToString(buf[:])
	}
	d = windowsDevice(id)
	if b := property(node, &keyName, make([]byte, 512)); len(b) > 1 {
		text := make([]uint16, len(b)/2)
		for i := range text {
			text[i] = uint16(b[2*i]) | uint16(b[2*i+1])<<8
		}
		d.label = windows.UTF16ToString(text)
	}
	if b := property(node, &keyAddress, make([]byte, 4)); len(b) == 4 {
		d.address = int(b[0]) | int(b[1])<<8
	}
	return d, true
}

// scan returns the phones by the path that opens them.
func scan() (map[string]LocalDevice, error) {
	paths, err := windows.CM_Get_Device_Interface_List("", &adbClass, deviceInterfacePresent)
	if err != nil && !errors.Is(err, windows.ERROR_NO_SUCH_DEVICE_INTERFACE) {
		return nil, err
	}
	out := map[string]LocalDevice{}
	for _, path := range paths {
		if d, ok := describe(path); ok {
			out[path] = d.local()
		}
	}
	return out, nil
}

func (*USB) List() ([]LocalDevice, error) {
	devices, err := scan()
	if err != nil {
		return nil, err
	}
	out := make([]LocalDevice, 0, len(devices))
	for _, d := range devices {
		out = append(out, d)
	}
	slices.SortFunc(out, func(a, b LocalDevice) int { return strings.Compare(a.LocalID, b.LocalID) })
	return out, nil
}

// HeldByOther can't tell: only opening the phone would, and that could take it
// from a program that is just starting to use it.
func (*USB) HeldByOther(string) (by Holder, held, known bool) { return Holder{}, false, false }

func openError(step string, err error) error {
	switch {
	case errors.Is(err, windows.ERROR_ACCESS_DENIED), errors.Is(err, windows.ERROR_SHARING_VIOLATION):
		// WinUSB allows one program for each phone.
		err = fmt.Errorf("%w (%w)", ErrHeld, err)
	case errors.Is(transferError(err), errDisconnected):
		err = fmt.Errorf("%w (%w)", ErrNotAttached, err)
	}
	return fmt.Errorf("%s: %w", step, err)
}

func (*USB) Open(ctx context.Context, id string) (Link, error) {
	devices, err := scan()
	if err != nil {
		return nil, err
	}
	for path, d := range devices {
		if d.LocalID != id {
			continue
		}
		pipes, adb, err := openWinUSB(path)
		if err != nil {
			return nil, err
		}
		if ctx.Err() != nil {
			pipes.Close()
			return nil, ctx.Err()
		}
		return newUSBLink(pipes, adb), nil
	}
	return nil, ErrNotAttached
}

func openWinUSB(path string) (_ *winPipes, adb adbInterface, err error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, adb, err
	}
	file, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
		nil, windows.OPEN_EXISTING, windows.FILE_ATTRIBUTE_NORMAL|windows.FILE_FLAG_OVERLAPPED, 0)
	if err != nil {
		return nil, adb, openError("open USB device", err)
	}
	p := &winPipes{file: file}
	if r, _, err := procInitialize.Call(uintptr(file), uintptr(unsafe.Pointer(&p.usb))); r == 0 {
		windows.CloseHandle(file)
		return nil, adb, openError("claim ADB interface", err)
	}
	var d [9]byte // USB_INTERFACE_DESCRIPTOR
	if r, _, err := procQueryInterface.Call(p.usb, 0, uintptr(unsafe.Pointer(&d))); r == 0 {
		p.Close()
		return nil, adb, openError("read ADB interface", err)
	}
	if !isADBInterface(d[5], d[6], d[7]) {
		p.Close()
		return nil, adb, errors.New("no ADB interface")
	}
	adb.number = d[2]
	for i := range uintptr(d[4]) {
		var info pipeInformation
		if r, _, _ := procQueryPipe.Call(p.usb, 0, i, uintptr(unsafe.Pointer(&info))); r == 0 || info.kind != pipeBulk {
			continue
		}
		if info.id&0x80 != 0 && adb.in == 0 {
			adb.in = info.id
		} else if info.id&0x80 == 0 && adb.out == 0 {
			adb.out, adb.maxPacket = info.id, int(info.maxPacket)
		}
	}
	p.in, p.out = adb.in, adb.out
	if adb.in == 0 || adb.out == 0 {
		p.Close()
		return nil, adb, errors.New("ADB interface lacks bulk endpoints")
	}
	return p, adb, nil
}

func transferError(err error) error {
	switch err {
	case windows.ERROR_GEN_FAILURE:
		return errStalled
	case windows.ERROR_OPERATION_ABORTED, windows.ERROR_REQUEST_ABORTED:
		return errCancelled
	case windows.ERROR_FILE_NOT_FOUND, windows.ERROR_DEVICE_NOT_CONNECTED, windows.ERROR_NO_SUCH_DEVICE:
		return errDisconnected
	}
	return err
}

type winPipes struct {
	file    windows.Handle
	usb     uintptr
	in, out byte

	mu      sync.Mutex
	aborted bool
}

// overlapped is a transfer in progress, with the memory that Windows uses for it.
type overlapped struct {
	state windows.Overlapped
	n     uint32
	pin   runtime.Pinner
}

// lost keeps the memory of abandoned transfers.
var lost struct {
	sync.Mutex
	transfers []*overlapped
}

func (p *winPipes) transfer(proc *windows.LazyProc, pipe byte, buf []byte) (int, error) {
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	o := &overlapped{state: windows.Overlapped{HEvent: event}}
	o.pin.Pin(o)
	var data unsafe.Pointer
	if len(buf) > 0 {
		o.pin.Pin(&buf[0])
		data = unsafe.Pointer(&buf[0])
	}
	done := func() { o.pin.Unpin(); windows.CloseHandle(event) }

	p.mu.Lock()
	if p.aborted {
		p.mu.Unlock()
		done()
		return 0, errCancelled
	}
	r, _, err := proc.Call(p.usb, uintptr(pipe), uintptr(data), uintptr(len(buf)), 0, uintptr(unsafe.Pointer(&o.state)))
	p.mu.Unlock()
	if r == 0 && err != windows.ERROR_IO_PENDING {
		done()
		return 0, transferError(err)
	}
	// Abort ends a transfer in progress; past that it gets a limited time.
	for late := 0; ; {
		event, err := windows.WaitForSingleObject(event, 250)
		if event == windows.WAIT_OBJECT_0 {
			break
		}
		p.mu.Lock()
		if p.aborted {
			late += 250
		}
		if late > abortTimeoutMS || err != nil {
			// Windows may still write to it.
			p.mu.Unlock()
			lost.Lock()
			lost.transfers = append(lost.transfers, o)
			lost.Unlock()
			return 0, errCancelled
		}
		p.mu.Unlock()
	}
	defer done()
	if r, _, err := procResult.Call(p.usb, uintptr(unsafe.Pointer(&o.state)), uintptr(unsafe.Pointer(&o.n)), 0); r == 0 {
		return 0, transferError(err)
	}
	return int(o.n), nil
}

func (p *winPipes) Read() ([]byte, error) {
	buf := make([]byte, inTransferSize)
	n, err := p.transfer(procReadPipe, p.in, buf)
	return buf[:n], err
}

func (p *winPipes) Write(b []byte) error {
	_, err := p.transfer(procWritePipe, p.out, b)
	return err
}

func (p *winPipes) Abort() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.aborted {
		return
	}
	p.aborted = true
	_, _, _ = procAbortPipe.Call(p.usb, uintptr(p.in))
	_, _, _ = procAbortPipe.Call(p.usb, uintptr(p.out))
}

func (p *winPipes) Close() {
	_, _, _ = procFree.Call(p.usb)
	windows.CloseHandle(p.file)
}
