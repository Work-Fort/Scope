// SPDX-License-Identifier: Apache-2.0

//go:build linux || darwin

package serialbridge

import (
	"errors"
	"fmt"
	"sync"
	"syscall"

	"golang.org/x/sys/unix"
)

// ttyKernel is what the kernel does to an open tty; tests watch it.
type ttyKernel interface {
	call(fd int, request uint) error
	getInt(fd int, request uint) (int, error)
	setInt(fd int, request uint, value int) error // by pointer
	getTermios(fd int) (*unix.Termios, error)
	// setTermios doesn't wait for written bytes: flow control could stop them.
	setTermios(fd int, t *unix.Termios, baud int) error
	flush(fd int, rx, tx bool) error
	drain(fd int) error
	lineCounts(fd int) (ttyErrorCounts, bool)
}

type ttyErrorCounts struct{ brk, framing, parity, overrun int32 }

// retry repeats a call that a signal interrupted.
func retry(call func() error) error {
	for {
		if err := call(); err != unix.EINTR {
			return err
		}
	}
}

type realKernel struct{}

func (realKernel) call(fd int, request uint) error { return unix.IoctlSetInt(fd, request, 0) }
func (realKernel) getInt(fd int, request uint) (int, error) {
	return unix.IoctlGetInt(fd, request)
}
func (realKernel) setInt(fd int, request uint, value int) error {
	return unix.IoctlSetPointerInt(fd, request, value)
}
func (realKernel) getTermios(fd int) (*unix.Termios, error) {
	return unix.IoctlGetTermios(fd, getTermios)
}

// ttyError sorts an errno.
func ttyError(step string, err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, unix.EBUSY), errors.Is(err, unix.EWOULDBLOCK):
		err = fmt.Errorf("%w (%w)", ErrHeld, err)
	case errors.Is(err, unix.EIO), errors.Is(err, unix.ENODEV), errors.Is(err, unix.ENXIO), errors.Is(err, unix.ENOENT):
		err = fmt.Errorf("%w (%w)", ErrNotAttached, err)
	case errors.Is(err, unix.EINVAL), errors.Is(err, unix.ENOTTY), errors.Is(err, unix.EOPNOTSUPP):
		err = fmt.Errorf("%w (%w)", ErrUnsupported, err)
	}
	return fmt.Errorf("%s: %w", step, err)
}

type tty struct {
	kernel   ttyKernel
	fd       int
	wake     [2]int // a pipe; a byte in it, never read, wakes every wait
	closing  chan struct{}
	close    func() error
	writing  sync.Mutex   // whole writes
	using    sync.RWMutex // read-locked by each call; Close waits for them
	settings sync.Mutex   // cfg, counts and breakOn
	cfg      Config
	counts   ttyErrorCounts
	breakOn  bool
}

func (p platform) open(path string, cfg Config) (Port, error) {
	// TIOCEXCL keeps out only those who come later. Look for the others before
	// touching the port.
	if by, held := p.holder(path); held {
		return nil, heldBy(by)
	}
	held := func(err error) error {
		if errors.Is(err, ErrHeld) {
			if by, _ := p.holder(path); by != (Holder{}) {
				return &HeldError{err, by}
			}
		}
		return err
	}
	var fd int
	// Without O_NONBLOCK it would wait for a carrier.
	err := retry(func() (err error) {
		fd, err = unix.Open(path, unix.O_RDWR|unix.O_NOCTTY|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
		return err
	})
	if err != nil {
		return nil, held(ttyError("open", err))
	}
	t := &tty{kernel: p.kernel, fd: fd, closing: make(chan struct{})}
	if err := t.take(cfg); err != nil {
		unix.Close(fd)
		return nil, held(err)
	}
	t.close = sync.OnceValue(t.closeOnce)
	return t, nil
}

func (t *tty) take(cfg Config) (err error) {
	if err := retry(func() error { return t.kernel.call(t.fd, unix.TIOCEXCL) }); err != nil {
		return ttyError("claim", err)
	}
	defer func() {
		if err != nil {
			_ = t.kernel.call(t.fd, unix.TIOCNXCL)
		}
	}()
	// Terminal programs that don't use TIOCEXCL lock the file.
	if err := retry(func() error { return unix.Flock(t.fd, unix.LOCK_EX|unix.LOCK_NB) }); err != nil {
		return ttyError("lock", err)
	}
	if err := t.apply(cfg); err != nil {
		return err
	}
	t.counts, _ = t.kernel.lineCounts(t.fd)
	// Not Pipe2, which macOS lacks.
	syscall.ForkLock.RLock()
	defer syscall.ForkLock.RUnlock()
	if err := unix.Pipe(t.wake[:]); err != nil {
		return ttyError("open", err)
	}
	unix.CloseOnExec(t.wake[0])
	unix.CloseOnExec(t.wake[1])
	return nil
}

func (t *tty) apply(cfg Config) error {
	if err := cfg.validate(); err != nil {
		return err
	}
	old, err := t.kernel.getTermios(t.fd)
	if err != nil {
		return ttyError("read line settings", err)
	}
	want := *old
	want.Iflag = 0
	want.Oflag = 0
	want.Lflag = 0
	// Without HUPCL, closing leaves DTR and RTS as they are.
	want.Cflag &^= controlFlags | unix.HUPCL
	want.Cflag |= unix.CREAD | unix.CLOCAL
	want.Cc[unix.VMIN], want.Cc[unix.VTIME] = 1, 0 // so that 0 bytes mean the end
	switch cfg.DataBits {
	case 5:
		want.Cflag |= unix.CS5
	case 6:
		want.Cflag |= unix.CS6
	case 7:
		want.Cflag |= unix.CS7
	case 8:
		want.Cflag |= unix.CS8
	}
	switch cfg.Parity {
	case ParityOdd, ParityMark:
		want.Cflag |= unix.PARENB | unix.PARODD
	case ParityEven, ParitySpace:
		want.Cflag |= unix.PARENB
	}
	if cfg.Parity == ParityMark || cfg.Parity == ParitySpace {
		if err := markParity(&want); err != nil {
			return err
		}
	}
	// UARTs send one and a half stop bits for two with 5 data bits, and only then.
	if (cfg.StopBits == OnePointFiveStopBits) != (cfg.StopBits != OneStopBit && cfg.DataBits == 5) {
		return fmt.Errorf("stop bits: %w", ErrUnsupported)
	}
	if cfg.StopBits != OneStopBit {
		want.Cflag |= unix.CSTOPB
	}
	switch cfg.Flow {
	case SoftwareFlowControl:
		want.Iflag |= unix.IXON | unix.IXOFF
		want.Cc[unix.VSTART], want.Cc[unix.VSTOP] = 0x11, 0x13
	case HardwareFlowControl:
		want.Cflag |= unix.CRTSCTS
	}
	setBaud(&want, cfg.Baud)
	set := func(s *unix.Termios, baud int) error {
		return ttyError("change line settings", retry(func() error { return t.kernel.setTermios(t.fd, s, baud) }))
	}
	if err := set(&want, cfg.Baud); err != nil {
		return err
	}
	// Drivers leave out what they can't do without an error.
	got, err := t.kernel.getTermios(t.fd)
	if err != nil {
		return ttyError("read line settings", err)
	}
	if got.Cflag&controlFlags != want.Cflag&controlFlags {
		if err := set(old, t.cfg.Baud); err != nil {
			return err
		}
		return fmt.Errorf("line settings %+v: %w", cfg, ErrUnsupported)
	}
	cfg.Baud = settledBaud(cfg.Baud, int(got.Ospeed))
	t.cfg = cfg
	return nil
}

// use keeps the descriptor open until done is called.
func (t *tty) use() (done func(), err error) {
	t.using.RLock()
	if t.closed() {
		t.using.RUnlock()
		return nil, ErrClosed
	}
	return t.using.RUnlock, nil
}

func (t *tty) closed() bool {
	select {
	case <-t.closing:
		return true
	default:
		return false
	}
}

func (t *tty) Read(b []byte) (int, error) {
	done, err := t.use()
	if err != nil {
		return 0, err
	}
	defer done()
	if len(b) == 0 {
		return 0, nil
	}
	for {
		if t.closed() {
			return 0, ErrClosed
		}
		n, err := unix.Read(t.fd, b)
		switch {
		case n > 0:
			return n, nil
		case err == unix.EAGAIN:
			if err := wait(t.fd, t.wake[0], false); err != nil && err != unix.EINTR {
				return 0, ttyError("read", err)
			}
		case err == nil:
			return 0, fmt.Errorf("read: %w", ErrNotAttached) // hung up
		case err != unix.EINTR:
			return 0, ttyError("read", err)
		}
	}
}

func (t *tty) Write(b []byte) (written int, err error) {
	done, err := t.use()
	if err != nil {
		return 0, err
	}
	defer done()
	t.writing.Lock()
	defer t.writing.Unlock()
	for written < len(b) {
		if t.closed() {
			return written, ErrClosed
		}
		n, err := unix.Write(t.fd, b[written:])
		written += max(n, 0)
		switch err {
		case nil, unix.EINTR:
		case unix.EAGAIN:
			if err := wait(t.fd, t.wake[0], true); err != nil && err != unix.EINTR {
				return written, ttyError("write", err)
			}
		default:
			return written, ttyError("write", err)
		}
	}
	return written, nil
}

func (t *tty) Close() error { return t.close() }

func (t *tty) closeOnce() error {
	close(t.closing)
	_, _ = unix.Write(t.wake[1], []byte{0})
	t.using.Lock()
	defer t.using.Unlock()
	if t.breakOn {
		_ = t.kernel.call(t.fd, unix.TIOCCBRK)
	}
	// Else the kernel waits up to 30 seconds for bytes that flow control stops.
	_ = t.kernel.flush(t.fd, true, true)
	// The claim is the terminal's, not the descriptor's: it would outlast this one
	// if another program had the port open too.
	_ = t.kernel.call(t.fd, unix.TIOCNXCL)
	unix.Close(t.wake[0])
	unix.Close(t.wake[1])
	return unix.Close(t.fd)
}

func (t *tty) Config() Config {
	t.settings.Lock()
	defer t.settings.Unlock()
	return t.cfg
}

func (t *tty) Configure(cfg Config) error {
	if err := t.Drain(); err != nil {
		return err
	}
	done, err := t.use()
	if err != nil {
		return err
	}
	defer done()
	t.settings.Lock()
	defer t.settings.Unlock()
	return t.apply(cfg)
}

func (t *tty) Drain() error {
	done, err := t.use()
	if err != nil {
		return err
	}
	defer done()
	cfg := t.Config()
	if cfg.Flow == NoFlowControl {
		// Nothing stops the bytes, so the kernel's own wait ends. It also knows
		// the adapter's buffer.
		return ttyError("send", retry(func() error { return t.kernel.drain(t.fd) }))
	}
	return awaitSent(t.closing, cfg.Baud, func() (int, error) {
		n, err := t.kernel.getInt(t.fd, unix.TIOCOUTQ)
		return n, ttyError("send", err)
	})
}

func (t *tty) Purge(rx, tx bool) error {
	done, err := t.use()
	if err != nil {
		return err
	}
	defer done()
	if !rx && !tx {
		return nil
	}
	return ttyError("purge", t.kernel.flush(t.fd, rx, tx))
}

func (t *tty) setLine(line int, on bool) error {
	done, err := t.use()
	if err != nil {
		return err
	}
	defer done()
	request := uint(unix.TIOCMBIC)
	if on {
		request = unix.TIOCMBIS
	}
	return ttyError("set control line", t.kernel.setInt(t.fd, request, line))
}

func (t *tty) SetDTR(on bool) error { return t.setLine(unix.TIOCM_DTR, on) }
func (t *tty) SetRTS(on bool) error { return t.setLine(unix.TIOCM_RTS, on) }

func (t *tty) SetBreak(on bool) error {
	done, err := t.use()
	if err != nil {
		return err
	}
	defer done()
	request := uint(unix.TIOCCBRK)
	if on {
		request = unix.TIOCSBRK
	}
	t.settings.Lock()
	defer t.settings.Unlock()
	if err := t.kernel.call(t.fd, request); err != nil {
		return ttyError("set break", err)
	}
	t.breakOn = on
	return nil
}

func (t *tty) lines() (int, error) {
	done, err := t.use()
	if err != nil {
		return 0, err
	}
	defer done()
	n, err := t.kernel.getInt(t.fd, unix.TIOCMGET)
	return n, ttyError("read control lines", err)
}

func (t *tty) Outputs() (dtr, rts bool, err error) {
	n, err := t.lines()
	return n&unix.TIOCM_DTR != 0, n&unix.TIOCM_RTS != 0, err
}

func (t *tty) ModemStatus() (ModemStatus, error) {
	n, err := t.lines()
	return ModemStatus{CTS: n&unix.TIOCM_CTS != 0, DSR: n&unix.TIOCM_DSR != 0, RI: n&unix.TIOCM_RI != 0, DCD: n&unix.TIOCM_CD != 0}, err
}

func (t *tty) LineErrors() (LineErrors, error) {
	done, err := t.use()
	if err != nil {
		return LineErrors{}, err
	}
	defer done()
	t.settings.Lock()
	defer t.settings.Unlock()
	now, ok := t.kernel.lineCounts(t.fd)
	if !ok {
		return LineErrors{}, nil
	}
	was := t.counts
	t.counts = now
	return LineErrors{Break: now.brk != was.brk, Framing: now.framing != was.framing, Parity: now.parity != was.parity, Overrun: now.overrun != was.overrun}, nil
}
