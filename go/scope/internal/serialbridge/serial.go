// SPDX-License-Identifier: Apache-2.0

// Package serialbridge finds this computer's serial ports, opens one exclusively
// and serves it over any byte stream with RFC 2217 (rfc2217.go).
//
// Line settings, DTR, RTS and break travel inside the byte stream, in order with
// the data: a bootloader's reset pulse must not overtake the bytes around it.
package serialbridge

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"slices"
	"strings"
	"sync"
)

var (
	// ErrNotAttached is a port that is not there, or was unplugged while open.
	ErrNotAttached = errors.New("serial port is not attached")
	// ErrInUse is a port that this program has open already.
	ErrInUse = errors.New("serial port is already open here")
	// ErrHeld is a port that another program has.
	ErrHeld = errors.New("another program holds the serial port")
	// ErrUnsupported is a setting that the port, or the system, doesn't have.
	ErrUnsupported = errors.New("not supported by the serial port")
	// ErrClosed is a port that was closed here.
	ErrClosed = errors.New("serial port is closed")
)

// PortInfo is a serial port of this computer.
type PortInfo struct {
	// ID names the port to Open. It is the adapter's own identity when Persistable;
	// else it is random and ends when the port is unplugged or this program exits.
	ID string
	// Persistable: ID may be stored, as it names the same hardware later on.
	Persistable bool
	// PhysicalPortID names the USB socket, whatever is plugged into it. Open takes
	// it too. Store it only when the owner explicitly chose the socket over the
	// board: another board in the same socket has the same one. Empty if unknown.
	PhysicalPortID string

	Name string // such as ttyUSB0, cu.usbserial-10 or COM3; may change any time
	Path string
	// Label is the product's name for itself, if any.
	Label               string
	USB                 bool
	VendorID, ProductID uint16
	// Serial is the USB serial number as reported, also when it is no identity.
	Serial string
}

type Parity byte

const (
	ParityNone Parity = iota
	ParityOdd
	ParityEven
	ParityMark
	ParitySpace
)

type StopBits byte

const (
	OneStopBit StopBits = iota
	TwoStopBits
	OnePointFiveStopBits
)

type FlowControl byte

const (
	NoFlowControl FlowControl = iota
	SoftwareFlowControl
	HardwareFlowControl
)

// Config is the line's settings.
type Config struct {
	Baud     int
	DataBits int
	Parity   Parity
	StopBits StopBits
	Flow     FlowControl
}

// DefaultConfig is 115200 8N1 without flow control.
var DefaultConfig = Config{Baud: 115200, DataBits: 8}

func (c Config) validate() error {
	if c.Baud <= 0 || c.Baud > math.MaxInt32 || c.DataBits < 5 || c.DataBits > 8 ||
		c.Parity > ParitySpace || c.StopBits > OnePointFiveStopBits || c.Flow > HardwareFlowControl {
		return fmt.Errorf("line settings %+v: %w", c, ErrUnsupported)
	}
	return nil
}

// settledBaud is the rate to report. Adapters divide a clock, so the real rate is
// often slightly off; clients take any other number than theirs as a refusal.
func settledBaud(wanted, actual int) int {
	if diff := math.Abs(float64(wanted - actual)); diff <= float64(wanted)*0.03 {
		return wanted
	}
	return actual
}

// ModemStatus is the lines that the device drives.
type ModemStatus struct{ CTS, DSR, RI, DCD bool }

// LineErrors is what went wrong on the line since the last question.
type LineErrors struct{ Break, Framing, Parity, Overrun bool }

// Port is an open serial port. Close ends a break and every other call, which then
// returns ErrClosed; a port that is unplugged returns ErrNotAttached.
type Port interface {
	io.ReadWriteCloser
	// Configure changes the settings once written bytes are on the line, as Drain
	// waits for them. After an error the old ones hold.
	Configure(Config) error
	Config() Config
	// Drain waits until written bytes are on the line. It gives up when flow
	// control stops them.
	Drain() error
	// Purge drops bytes received but not read, or written but not sent.
	Purge(rx, tx bool) error
	SetDTR(on bool) error
	SetRTS(on bool) error
	SetBreak(on bool) error
	// Outputs is how DTR and RTS are.
	Outputs() (dtr, rts bool, err error)
	ModemStatus() (ModemStatus, error)
	LineErrors() (LineErrors, error)
}

// Holder is the program that has a port; the zero Holder is an unknown one.
type Holder struct {
	Name string
	PID  int
}

// HeldError is an ErrHeld that knows the program.
type HeldError struct {
	Err error
	By  Holder
}

func (e *HeldError) Unwrap() error { return e.Err }
func (e *HeldError) Error() string {
	return fmt.Sprintf("%v: %s (PID %d)", e.Err, e.By.Name, e.By.PID)
}

func heldBy(by Holder) error {
	if by == (Holder{}) {
		return ErrHeld
	}
	return &HeldError{ErrHeld, by}
}

// System is the serial ports of this computer.
type System struct {
	platform

	mu       sync.Mutex
	sessions map[string]string // IDs of ports without an identity, by attachment
	opened   map[string]bool   // by path
}

func NewSystem() *System { return &System{platform: newPlatform()} }

// List returns the ports by name.
func (s *System) List() ([]PortInfo, error) {
	// Under the lock, so that an older scan doesn't end the sessions of a newer one.
	s.mu.Lock()
	defer s.mu.Unlock()
	found, err := s.scan()
	if err != nil {
		return nil, fmt.Errorf("list serial ports: %w", err)
	}
	ports := s.identify(found)
	slices.SortFunc(ports, func(a, b PortInfo) int { return strings.Compare(a.Name, b.Name) })
	return ports, nil
}

func (s *System) find(id string) (PortInfo, error) {
	ports, err := s.List()
	if err != nil {
		return PortInfo{}, err
	}
	for _, p := range ports {
		if id != "" && (p.ID == id || p.PhysicalPortID == id) {
			return p, nil
		}
	}
	return PortInfo{}, ErrNotAttached
}

// HeldByOther finds the program that has the port, without opening it. Only Linux
// tells, and only about programs that this user may inspect.
func (s *System) HeldByOther(id string) (by Holder, held bool) {
	p, err := s.find(id)
	if err != nil {
		return Holder{}, false
	}
	return s.holder(p.Path)
}

// Open takes the port for this program alone, by its ID or PhysicalPortID. The
// zero Config is DefaultConfig.
//
// It never sets DTR or RTS, which reset many boards. Linux and macOS raise both
// by themselves when nobody had the port open and it was last closed with "hang
// up on close"; Open turns that off, so that closing and opening again leave the
// lines alone.
func (s *System) Open(ctx context.Context, id string, cfg Config) (Port, error) {
	if cfg == (Config{}) {
		cfg = DefaultConfig
	}
	if err := cfg.validate(); err != nil {
		return nil, err
	}
	p, err := s.find(id)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	s.mu.Lock()
	if s.opened[p.Path] {
		s.mu.Unlock()
		return nil, ErrInUse
	}
	if s.opened == nil {
		s.opened = map[string]bool{}
	}
	s.opened[p.Path] = true
	s.mu.Unlock()
	free := func() {
		s.mu.Lock()
		delete(s.opened, p.Path)
		s.mu.Unlock()
	}
	port, err := s.open(p.Path, cfg)
	if err == nil && ctx.Err() != nil {
		port.Close()
		err = ctx.Err()
	}
	if err != nil {
		free()
		return nil, fmt.Errorf("open %s: %w", p.Name, err)
	}
	return &ownedPort{Port: port, free: sync.OnceFunc(free)}, nil
}

// ownedPort frees the port in its System once it is closed.
type ownedPort struct {
	Port
	free func()
}

func (p *ownedPort) Close() error {
	err := p.Port.Close()
	p.free()
	return err
}
