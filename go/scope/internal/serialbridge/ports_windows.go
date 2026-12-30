// SPDX-License-Identifier: Apache-2.0

package serialbridge

import (
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"
	"unsafe"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

type platform struct{}

func newPlatform() platform { return platform{} }

var (
	// portsClass is GUID_DEVCLASS_PORTS, "Ports (COM & LPT)".
	portsClass = windows.GUID{Data1: 0x4d36e978, Data2: 0xe325, Data3: 0x11ce, Data4: [8]byte{0xbf, 0xc1, 0x08, 0x00, 0x2b, 0xe1, 0x03, 0x18}}

	cfgmgr       = windows.NewLazySystemDLL("cfgmgr32.dll")
	procParent   = cfgmgr.NewProc("CM_Get_Parent")
	procDeviceID = cfgmgr.NewProc("CM_Get_Device_IDW")
)

func parentID(node windows.DEVINST) string {
	var parent uint32
	if r, _, _ := procParent.Call(uintptr(unsafe.Pointer(&parent)), uintptr(node), 0); r != 0 {
		return ""
	}
	var buf [201]uint16 // MAX_DEVICE_ID_LEN and a zero
	if r, _, _ := procDeviceID.Call(uintptr(parent), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), 0); r != 0 {
		return ""
	}
	return windows.UTF16ToString(buf[:])
}

func (platform) scan() ([]attached, error) {
	set, err := windows.SetupDiGetClassDevsEx(&portsClass, "", 0, windows.DIGCF_PRESENT, 0, "")
	if err != nil {
		return nil, err
	}
	defer set.Close()
	var out []attached
	seen := map[string]bool{}
	for i := 0; ; i++ {
		device, err := set.EnumDeviceInfo(i)
		if errors.Is(err, windows.ERROR_NO_MORE_ITEMS) {
			break
		}
		if err != nil {
			continue
		}
		name := portName(set, device)
		if !strings.HasPrefix(name, "COM") {
			continue // a printer port
		}
		id, err := set.DeviceInstanceID(device)
		if err != nil {
			continue // unplugged meanwhile
		}
		a := windowsPort(id, parentID(device.DevInst))
		a.name, a.path, a.attachment = name, `\\.\`+name, id
		a.label, _ = property(set, device, windows.SPDRP_DEVICEDESC).(string)
		if a.usb {
			if paths, _ := property(set, device, windows.SPDRP_LOCATION_PATHS).([]string); len(paths) > 0 {
				a.socket = paths[0]
			}
		}
		seen[name] = true
		out = append(out, a)
	}
	// Some virtual ports are in no device class.
	for _, name := range mappedPorts() {
		if !seen[name] {
			seen[name] = true
			out = append(out, attached{name: name, path: `\\.\` + name, iface: -1})
		}
	}
	return out, nil
}

func property(set windows.DevInfo, device *windows.DevInfoData, which windows.SPDRP) any {
	v, err := set.DeviceRegistryProperty(device, which)
	if err != nil {
		return nil
	}
	return v
}

func portName(set windows.DevInfo, device *windows.DevInfoData) string {
	h, err := set.OpenDevRegKey(device, windows.DICS_FLAG_GLOBAL, 0, windows.DIREG_DEV, windows.KEY_QUERY_VALUE)
	if err != nil {
		return ""
	}
	key := registry.Key(h)
	defer key.Close()
	name, _, _ := key.GetStringValue("PortName")
	return name
}

func mappedPorts() (names []string) {
	key, err := registry.OpenKey(registry.LOCAL_MACHINE, `HARDWARE\DEVICEMAP\SERIALCOMM`, registry.QUERY_VALUE)
	if err != nil {
		return nil // there is none without ports
	}
	defer key.Close()
	values, _ := key.ReadValueNames(-1)
	for _, v := range values {
		if name, _, err := key.GetStringValue(v); err == nil && strings.HasPrefix(name, "COM") {
			names = append(names, name)
		}
	}
	return names
}

func (platform) holder(string) (Holder, bool) { return Holder{}, false }

func comError(step string, err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, winio.ErrFileClosed):
		return ErrClosed
	case errors.Is(err, windows.ERROR_FILE_NOT_FOUND), errors.Is(err, windows.ERROR_DEVICE_NOT_CONNECTED), errors.Is(err, windows.ERROR_GEN_FAILURE),
		errors.Is(err, windows.ERROR_BAD_COMMAND), errors.Is(err, windows.ERROR_NO_SUCH_DEVICE), errors.Is(err, windows.ERROR_DEVICE_REMOVED),
		errors.Is(err, windows.ERROR_OPERATION_ABORTED), errors.Is(err, windows.ERROR_ACCESS_DENIED), errors.Is(err, windows.ERROR_INVALID_HANDLE):
		// An open port answers with any of these once it is unplugged.
		err = fmt.Errorf("%w (%w)", ErrNotAttached, err)
	case errors.Is(err, windows.ERROR_INVALID_PARAMETER), errors.Is(err, windows.ERROR_INVALID_FUNCTION), errors.Is(err, windows.ERROR_NOT_SUPPORTED):
		err = fmt.Errorf("%w (%w)", ErrUnsupported, err)
	}
	return fmt.Errorf("%s: %w", step, err)
}

// Bits of DCB.Flags that x/sys doesn't name.
const (
	dcbBinary       = 1 << 0
	dcbParity       = 1 << 1
	dcbOutCTS       = 1 << 2
	dcbOutX         = 1 << 8
	dcbInX          = 1 << 9
	dcbDTRControl   = 3 << 4
	dcbRTSControl   = 3 << 12
	purgeRX         = windows.PURGE_RXCLEAR
	purgeTX         = windows.PURGE_TXCLEAR
	noReadTimeout   = 1<<32 - 2 // the longest that isn't special
	maxDWORD        = 1<<32 - 1
	commOverrun     = 0x0002 // CE_OVERRUN
	commQueueFull   = 0x0001 // CE_RXOVER
	commParity      = 0x0004 // CE_RXPARITY
	commFrame       = 0x0008 // CE_FRAME
	commBreak       = 0x0010 // CE_BREAK
	modemCTS        = 0x0010 // MS_CTS_ON
	modemDSR        = 0x0020
	modemRing       = 0x0040
	modemDCD        = 0x0080
	escapeSetRTS    = 3
	escapeClearRTS  = 4
	escapeClrBreak  = 9
	commBufferBytes = 64 << 10
)

type comPort struct {
	handle  windows.Handle
	file    io.ReadWriteCloser // on handle, with overlapped I/O
	closing chan struct{}
	close   func() error
	using   sync.RWMutex // read-locked by calls on handle; Close waits for them

	mu       sync.Mutex
	cfg      Config
	dtr, rts bool
	breakOn  bool
	errors   uint32 // CE_ bits not asked for yet, as Windows forgets them once told
}

func (platform) open(path string, cfg Config) (Port, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	// No sharing: Windows lets one program open a serial port.
	h, err := windows.CreateFile(name, windows.GENERIC_READ|windows.GENERIC_WRITE, 0, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OVERLAPPED, 0)
	if errors.Is(err, windows.ERROR_ACCESS_DENIED) || errors.Is(err, windows.ERROR_SHARING_VIOLATION) {
		return nil, fmt.Errorf("open: %w (%w)", ErrHeld, err)
	}
	if err != nil {
		return nil, comError("open", err)
	}
	c := &comPort{handle: h, closing: make(chan struct{})}
	_ = windows.SetupComm(h, commBufferBytes, commBufferBytes) // a wish
	if err := c.apply(cfg); err != nil {
		windows.CloseHandle(h)
		return nil, err
	}
	// A read returns what there is, or waits for the first byte.
	timeouts := windows.CommTimeouts{ReadIntervalTimeout: maxDWORD, ReadTotalTimeoutMultiplier: maxDWORD, ReadTotalTimeoutConstant: noReadTimeout}
	if err := windows.SetCommTimeouts(h, &timeouts); err != nil {
		windows.CloseHandle(h)
		return nil, comError("open", err)
	}
	if c.file, err = winio.NewOpenFile(h); err != nil {
		windows.CloseHandle(h)
		return nil, comError("open", err)
	}
	c.close = sync.OnceValue(func() error {
		close(c.closing)
		c.using.Lock()
		defer c.using.Unlock()
		if c.breakOn {
			_ = windows.EscapeCommFunction(h, escapeClrBreak)
		}
		return c.file.Close() // ends reads and writes
	})
	return c, nil
}

// apply keeps DTR and RTS as they are, except that RTS becomes the driver's with
// hardware flow control. The caller has c.mu, or c alone.
func (c *comPort) apply(cfg Config) error {
	if err := cfg.validate(); err != nil {
		return err
	}
	dcb := windows.DCB{DCBlength: uint32(unsafe.Sizeof(windows.DCB{}))}
	if err := windows.GetCommState(c.handle, &dcb); err != nil {
		return comError("read line settings", err)
	}
	dtr := dcb.Flags&dcbDTRControl != windows.DTR_CONTROL_DISABLE
	rts := dcb.Flags&dcbRTSControl != windows.RTS_CONTROL_DISABLE
	if c.file != nil { // set since, which the DCB doesn't show
		dtr, rts = c.dtr, c.rts
	}
	dcb.Flags = dcbBinary
	if dtr {
		dcb.Flags |= windows.DTR_CONTROL_ENABLE
	}
	switch {
	case cfg.Flow == HardwareFlowControl:
		dcb.Flags |= windows.RTS_CONTROL_HANDSHAKE | dcbOutCTS
	case rts:
		dcb.Flags |= windows.RTS_CONTROL_ENABLE
	}
	if cfg.Flow == SoftwareFlowControl {
		dcb.Flags |= dcbOutX | dcbInX
		dcb.XonChar, dcb.XoffChar = 0x11, 0x13
		dcb.XonLim, dcb.XoffLim = 2048, 512
	}
	if cfg.Parity != ParityNone {
		dcb.Flags |= dcbParity
	}
	dcb.BaudRate, dcb.ByteSize = uint32(cfg.Baud), uint8(cfg.DataBits)
	dcb.Parity = uint8(cfg.Parity) // the same numbers
	dcb.StopBits = map[StopBits]uint8{OneStopBit: 0, OnePointFiveStopBits: 1, TwoStopBits: 2}[cfg.StopBits]
	// It fails and changes nothing when the port can't do it.
	if err := windows.SetCommState(c.handle, &dcb); err != nil {
		return comError("change line settings", err)
	}
	c.cfg, c.dtr, c.rts = cfg, dtr, rts
	return nil
}

func (c *comPort) closed() bool {
	select {
	case <-c.closing:
		return true
	default:
		return false
	}
}

func (c *comPort) use() (done func(), err error) {
	c.using.RLock()
	if c.closed() {
		c.using.RUnlock()
		return nil, ErrClosed
	}
	return c.using.RUnlock, nil
}

// ioError is comError, but a call that Close cut short was not unplugged.
func (c *comPort) ioError(step string, err error) error {
	if err != nil && c.closed() {
		return ErrClosed
	}
	return comError(step, err)
}

func (c *comPort) Read(b []byte) (int, error) {
	for {
		n, err := c.file.Read(b)
		if n > 0 || len(b) == 0 {
			return n, nil
		}
		if err != nil && err != io.EOF {
			return 0, c.ioError("read", err)
		}
		// Nothing: it timed out, or the driver says so instead of failing.
		if err := c.lineErrors(); err != nil {
			return 0, err
		}
		select {
		case <-c.closing:
			return 0, ErrClosed
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func (c *comPort) Write(b []byte) (int, error) {
	written := 0
	for written < len(b) {
		n, err := c.file.Write(b[written:])
		written += n
		if err != nil {
			return written, c.ioError("write", err)
		}
		if n == 0 {
			return written, io.ErrShortWrite
		}
	}
	return written, nil
}

func (c *comPort) Close() error { return c.close() }

func (c *comPort) Config() Config {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.cfg
}

func (c *comPort) Configure(cfg Config) error {
	if err := c.Drain(); err != nil {
		return err
	}
	done, err := c.use()
	if err != nil {
		return err
	}
	defer done()
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.apply(cfg)
}

func (c *comPort) Drain() error {
	done, err := c.use()
	if err != nil {
		return err
	}
	defer done()
	cfg := c.Config()
	if cfg.Flow == NoFlowControl {
		return c.ioError("send", windows.FlushFileBuffers(c.handle))
	}
	return awaitSent(c.closing, cfg.Baud, func() (int, error) {
		stat, err := c.status()
		return int(stat.CBOutQue), err
	})
}

// status also collects the line's errors.
func (c *comPort) status() (stat windows.ComStat, err error) {
	var bits uint32
	if err := windows.ClearCommError(c.handle, &bits, &stat); err != nil {
		return stat, comError("read line state", err)
	}
	c.mu.Lock()
	c.errors |= bits
	c.mu.Unlock()
	return stat, nil
}

func (c *comPort) lineErrors() error {
	done, err := c.use()
	if err != nil {
		return err
	}
	defer done()
	_, err = c.status()
	return err
}

func (c *comPort) LineErrors() (LineErrors, error) {
	if err := c.lineErrors(); err != nil {
		return LineErrors{}, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	bits := c.errors
	c.errors = 0
	return LineErrors{Break: bits&commBreak != 0, Framing: bits&commFrame != 0, Parity: bits&commParity != 0, Overrun: bits&(commOverrun|commQueueFull) != 0}, nil
}

func (c *comPort) Purge(rx, tx bool) error {
	done, err := c.use()
	if err != nil {
		return err
	}
	defer done()
	var queues uint32
	if rx {
		queues |= purgeRX
	}
	if tx {
		queues |= purgeTX
	}
	return comError("purge", windows.PurgeComm(c.handle, queues))
}

// escape calls EscapeCommFunction and then remembers the line's state.
func (c *comPort) escape(on bool, set, clear uint32, state *bool) error {
	done, err := c.use()
	if err != nil {
		return err
	}
	defer done()
	c.mu.Lock()
	defer c.mu.Unlock()
	function := clear
	if on {
		function = set
	}
	if err := windows.EscapeCommFunction(c.handle, function); err != nil {
		return comError("set control line", err)
	}
	*state = on
	return nil
}

func (c *comPort) SetDTR(on bool) error { return c.escape(on, windows.SETDTR, windows.CLRDTR, &c.dtr) }
func (c *comPort) SetRTS(on bool) error { return c.escape(on, escapeSetRTS, escapeClearRTS, &c.rts) }
func (c *comPort) SetBreak(on bool) error {
	return c.escape(on, windows.SETBREAK, escapeClrBreak, &c.breakOn)
}

func (c *comPort) Outputs() (dtr, rts bool, err error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.dtr, c.rts, nil
}

func (c *comPort) ModemStatus() (ModemStatus, error) {
	done, err := c.use()
	if err != nil {
		return ModemStatus{}, err
	}
	defer done()
	var bits uint32
	if err := windows.GetCommModemStatus(c.handle, &bits); err != nil {
		return ModemStatus{}, comError("read modem status", err)
	}
	return ModemStatus{CTS: bits&modemCTS != 0, DSR: bits&modemDSR != 0, RI: bits&modemRing != 0, DCD: bits&modemDCD != 0}, nil
}
