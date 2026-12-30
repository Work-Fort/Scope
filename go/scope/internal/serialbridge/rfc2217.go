// SPDX-License-Identifier: Apache-2.0

package serialbridge

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"sync"
	"time"
)

// Telnet, RFC 854 and 855.
const (
	telnetSE   = 240
	telnetSB   = 250
	telnetWILL = 251
	telnetWONT = 252
	telnetDO   = 253
	telnetDONT = 254
	telnetIAC  = 255

	optionBinary  = 0 // TRANSMIT-BINARY, RFC 856
	optionSGA     = 3 // SUPPRESS-GO-AHEAD, RFC 858
	optionComPort = 44
)

// Commands of COM-PORT-OPTION, RFC 2217. The server's have serverOffset added.
const (
	comSignature        = 0
	comSetBaudRate      = 1
	comSetDataSize      = 2
	comSetParity        = 3
	comSetStopSize      = 4
	comSetControl       = 5
	comNotifyLineState  = 6
	comNotifyModemState = 7
	comSuspend          = 8
	comResume           = 9
	comSetLineMask      = 10
	comSetModemMask     = 11
	comPurgeData        = 12

	serverOffset = 100
)

// Values of SET-CONTROL.
const (
	controlAskFlow = iota
	controlNoFlow
	controlSoftwareFlow
	controlHardwareFlow
	controlAskBreak
	controlBreakOn
	controlBreakOff
	controlAskDTR
	controlDTROn
	controlDTROff
	controlAskRTS
	controlRTSOn
	controlRTSOff
	controlAskInboundFlow
	controlInboundNoFlow
	controlInboundSoftwareFlow
	controlInboundHardwareFlow
	controlDCDFlow
	controlDTRFlow
	controlDSRFlow
)

// Bits of NOTIFY-LINESTATE and NOTIFY-MODEMSTATE.
const (
	lineOverrun = 1 << 1
	lineParity  = 1 << 2
	lineFraming = 1 << 3
	lineBreak   = 1 << 4

	modemDeltaCTS = 1 << 0
	modemDeltaDSR = 1 << 1
	modemRingEnd  = 1 << 2
	modemDeltaDCD = 1 << 3
	modemOnCTS    = 1 << 4
	modemOnDSR    = 1 << 5
	modemOnRI     = 1 << 6
	modemOnDCD    = 1 << 7
)

const (
	signature = "WorkFort"
	// maxSuboption is more than any command needs; longer ones are dropped.
	maxSuboption = 1024
	// statusInterval is how often the port is asked for its modem lines and errors.
	statusInterval = 50 * time.Millisecond
	chunkSize      = 16 << 10
)

// Serve lets the client at the other end of stream use the port, until either
// ends or ctx is done, and closes both. It returns nil when the client left,
// ErrNotAttached when the port was unplugged, and ctx's error.
//
// The client's bytes and commands take effect one after the other: a command
// waits until the bytes before it are on the line. Serve doesn't touch the port's
// settings or control lines unless the client says so.
//
// Data is binary in both directions from the start. A client that never agrees to
// TRANSMIT-BINARY gets no special treatment of CR.
func Serve(ctx context.Context, stream io.ReadWriteCloser, port Port) error {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	s := &comServer{stream: stream, port: port, modemMask: 255}
	s.resumed = sync.NewCond(&s.mu)
	s.lost = sync.OnceFunc(func() { time.AfterFunc(lastWords, func() { cancel(errClientLost) }) })
	// Closing is what ends calls that wait, some of them with s.mu.
	shut := sync.OnceFunc(func() {
		stream.Close()
		port.Close()
		s.end()
	})
	context.AfterFunc(ctx, shut)
	var wg sync.WaitGroup
	wg.Go(func() { cancel(s.fromPort()) })
	wg.Go(func() {
		if err := s.watchLines(ctx); err != nil {
			cancel(err)
		}
	})
	s.negotiate()
	err := s.fromClient()
	if err == nil {
		if ctx.Err() == nil {
			_ = port.Drain() // the client's last bytes
		}
		err = errClientLeft
	}
	cancel(err)
	shut()
	wg.Wait()
	if err := context.Cause(ctx); !errors.Is(err, errClientLeft) {
		return err
	}
	return nil
}

var (
	errClientLeft = errors.New("the client closed the stream")
	errClientLost = errors.New("serial client: the connection takes no more bytes")
)

// lastWords is how long the client's bytes are still read after sending to it
// has failed: one that writes and leaves at once means what it wrote.
const lastWords = 2 * time.Second

// optionState is one direction of a Telnet option.
type optionState byte

const (
	optionOff    optionState = iota
	optionWanted             // offered or asked for, not answered yet
	optionOn
)

type comServer struct {
	stream io.ReadWriteCloser
	port   Port

	lost func() // sending has failed

	// Only the goroutine that reads the client uses these.
	breakOn bool
	parser  telnetParser

	writing sync.Mutex // whole writes to stream; taken after mu

	mu        sync.Mutex
	us, them  [256]optionState
	resumed   *sync.Cond // suspended, ended or held has changed
	suspended bool
	ended     bool
	held      []byte // read from the port, not on its way to the client yet
	lineMask  byte
	modemMask byte
	modem     ModemStatus // the last one that the client can know
}

func (s *comServer) end() {
	s.mu.Lock()
	s.ended = true
	s.resumed.Broadcast()
	s.mu.Unlock()
}

func (s *comServer) send(b []byte) {
	s.writing.Lock()
	defer s.writing.Unlock()
	s.sendLocked(b)
}

func (s *comServer) sendLocked(b []byte) {
	if n, err := s.stream.Write(b); err != nil || n < len(b) {
		s.lost()
	}
}

func escapeIAC(b []byte) []byte {
	return bytes.ReplaceAll(b, []byte{telnetIAC}, []byte{telnetIAC, telnetIAC})
}

// reply sends a command with the server's code.
func (s *comServer) reply(command byte, value ...byte) {
	b := []byte{telnetIAC, telnetSB, optionComPort, command + serverOffset}
	b = append(b, escapeIAC(value)...)
	s.send(append(b, telnetIAC, telnetSE))
}

func (s *comServer) negotiate() {
	s.mu.Lock()
	var b []byte
	for _, option := range []byte{optionBinary, optionSGA} {
		s.us[option], s.them[option] = optionWanted, optionWanted
		b = append(b, telnetIAC, telnetWILL, option, telnetIAC, telnetDO, option)
	}
	s.them[optionComPort] = optionWanted
	b = append(b, telnetIAC, telnetDO, optionComPort)
	s.mu.Unlock()
	s.send(b)
}

// option answers WILL, WONT, DO and DONT. Only a change gets an answer, else two
// sides could confirm to each other forever.
func (s *comServer) option(verb, option byte) error {
	known := option == optionBinary || option == optionSGA || option == optionComPort
	side, yes, no := &s.them, byte(telnetDO), byte(telnetDONT)
	if verb == telnetDO || verb == telnetDONT {
		side, yes, no = &s.us, telnetWILL, telnetWONT
	}
	on := verb == telnetWILL || verb == telnetDO
	s.mu.Lock()
	was := side[option]
	comPort := s.comPortOn()
	var answer byte
	switch {
	case on && !known:
		answer = no
	case on:
		side[option] = optionOn
		if was == optionOff {
			answer = yes
		}
	default:
		side[option] = optionOff
		if was == optionOn {
			answer = no
		}
	}
	started := !comPort && s.comPortOn()
	s.mu.Unlock()
	if answer != 0 {
		s.send([]byte{telnetIAC, answer, option})
	}
	if started {
		return s.notifyModem(true)
	}
	return nil
}

// comPortOn: clients differ in which side they switch on. The caller has s.mu.
func (s *comServer) comPortOn() bool {
	return s.them[optionComPort] == optionOn || s.us[optionComPort] == optionOn
}

// fromPort sends what the device says. It always returns an error.
func (s *comServer) fromPort() error {
	buf := make([]byte, chunkSize)
	for {
		n, err := s.port.Read(buf)
		if n > 0 {
			s.forward(buf[:n])
		}
		if err == io.EOF || err == nil && n == 0 {
			err = ErrNotAttached
		}
		if err != nil {
			return err
		}
	}
}

func (s *comServer) forward(b []byte) {
	s.mu.Lock()
	s.held = b
	for s.suspended && !s.ended && s.held != nil {
		s.resumed.Wait()
	}
	b, s.held = s.held, nil
	if b == nil || s.ended {
		s.mu.Unlock()
		return
	}
	// Taken before s.mu is given up, so that no purge is confirmed in between.
	s.writing.Lock()
	s.mu.Unlock()
	defer s.writing.Unlock()
	s.sendLocked(escapeIAC(b))
}

// watchLines tells the client about modem lines and errors.
func (s *comServer) watchLines(ctx context.Context) error {
	tick := time.NewTicker(statusInterval)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-tick.C:
		}
		s.mu.Lock()
		on, lineMask, modemMask := s.comPortOn(), s.lineMask, s.modemMask
		s.mu.Unlock()
		if on && modemMask != 0 {
			if err := s.notifyModem(false); err != nil {
				return err
			}
		}
		if on && lineMask != 0 {
			if err := s.notifyLine(false); err != nil {
				return err
			}
		}
	}
}

// fatal is err if the port is gone, and nil if it merely can't do something.
func fatal(err error) error {
	if errors.Is(err, ErrNotAttached) || errors.Is(err, ErrClosed) {
		return err
	}
	return nil
}

// notifyModem sends the modem lines if they changed where the client's mask has
// bits, or if always.
func (s *comServer) notifyModem(always bool) error {
	now, err := s.port.ModemStatus()
	if err := fatal(err); err != nil {
		return err
	}
	if err != nil {
		now = ModemStatus{} // a port without such lines
	}
	bit := func(on bool, b byte) byte {
		if on {
			return b
		}
		return 0
	}
	// Held until it is sent, so that two notifications don't change places.
	s.mu.Lock()
	defer s.mu.Unlock()
	was := s.modem
	s.modem = now
	state := bit(now.CTS, modemOnCTS) | bit(now.DSR, modemOnDSR) | bit(now.RI, modemOnRI) | bit(now.DCD, modemOnDCD) |
		bit(now.CTS != was.CTS, modemDeltaCTS) | bit(now.DSR != was.DSR, modemDeltaDSR) | bit(was.RI && !now.RI, modemRingEnd) | bit(now.DCD != was.DCD, modemDeltaDCD)
	changed := bit(now.CTS != was.CTS, modemOnCTS|modemDeltaCTS) | bit(now.DSR != was.DSR, modemOnDSR|modemDeltaDSR) |
		bit(now.RI != was.RI, modemOnRI) | bit(was.RI && !now.RI, modemRingEnd) | bit(now.DCD != was.DCD, modemOnDCD|modemDeltaDCD)
	if !always && changed&s.modemMask == 0 {
		return nil
	}
	s.reply(comNotifyModemState, state&s.modemMask)
	return nil
}

// notifyLine sends the errors since the last time, as notifyModem does.
func (s *comServer) notifyLine(always bool) error {
	e, err := s.port.LineErrors()
	if err := fatal(err); err != nil {
		return err
	}
	var state byte
	for _, f := range []struct {
		on  bool
		bit byte
	}{{e.Break, lineBreak}, {e.Framing, lineFraming}, {e.Parity, lineParity}, {e.Overrun, lineOverrun}} {
		if f.on {
			state |= f.bit
		}
	}
	s.mu.Lock()
	mask := s.lineMask
	s.mu.Unlock()
	if always {
		mask = 255 // the client asks for the state itself
	}
	if !always && state&mask == 0 {
		return nil
	}
	s.reply(comNotifyLineState, state&mask)
	return nil
}

// fromClient returns nil at the end of the stream.
func (s *comServer) fromClient() error {
	buf := make([]byte, chunkSize)
	for {
		n, err := s.stream.Read(buf)
		if err := s.parser.parse(buf[:n], s); err != nil {
			return err
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return fmt.Errorf("serial client: %w", err)
		}
	}
}

func (s *comServer) data(b []byte) error {
	n, err := s.port.Write(b)
	if err == nil && n < len(b) {
		err = io.ErrShortWrite
	}
	return err
}

func (s *comServer) suboption(b []byte) error {
	if len(b) < 2 || b[0] != optionComPort {
		return nil
	}
	command, value := b[1], b[2:]
	if command == comSignature {
		if len(value) > 0 {
			return nil // the client's own
		}
		s.reply(comSignature, []byte(signature)...)
		return nil
	}
	switch command {
	case comNotifyLineState:
		return s.notifyLine(true)
	case comNotifyModemState:
		return s.notifyModem(true)
	case comSuspend, comResume:
		s.mu.Lock()
		s.suspended = command == comSuspend
		s.resumed.Broadcast()
		s.mu.Unlock()
		return nil
	case comSetBaudRate:
		if len(value) != 4 {
			return nil
		}
		return s.setBaudRate(binary.BigEndian.Uint32(value))
	}
	if len(value) != 1 {
		return nil
	}
	v := value[0]
	switch command {
	case comSetDataSize:
		err := s.configure(v != 0, func(c *Config) { c.DataBits = int(v) })
		return s.settled(err, command, func(c Config) byte { return byte(c.DataBits) })
	case comSetParity: // 1 is none
		err := s.configure(v != 0, func(c *Config) { c.Parity = Parity(v - 1) })
		return s.settled(err, command, func(c Config) byte { return byte(c.Parity) + 1 })
	case comSetStopSize: // 1, 2, and 3 for one and a half
		err := s.configure(v != 0, func(c *Config) { c.StopBits = StopBits(v - 1) })
		return s.settled(err, command, func(c Config) byte { return byte(c.StopBits) + 1 })
	case comSetControl:
		return s.control(v)
	case comSetLineMask:
		s.mu.Lock()
		was := s.lineMask
		s.lineMask = v
		s.mu.Unlock()
		if was == 0 {
			_, _ = s.port.LineErrors() // errors from before are not news
		}
		s.reply(command, v)
		return nil
	case comSetModemMask:
		s.mu.Lock()
		s.modemMask = v
		s.mu.Unlock()
		s.reply(command, v)
		return nil
	case comPurgeData:
		return s.purge(v)
	}
	return nil
}

func (s *comServer) setBaudRate(baud uint32) error {
	if err := s.configure(baud != 0, func(c *Config) { c.Baud = int(min(baud, math.MaxInt32)) }); err != nil {
		return err
	}
	s.reply(comSetBaudRate, binary.BigEndian.AppendUint32(nil, uint32(s.port.Config().Baud))...)
	return nil
}

// configure changes a setting unless the client only asks for it. A refusal is no
// error: the client learns the setting that holds instead.
func (s *comServer) configure(set bool, change func(*Config)) error {
	was := s.port.Config()
	c := was
	if set {
		change(&c)
	}
	if c == was || c.validate() != nil {
		return nil
	}
	return fatal(s.port.Configure(c))
}

// settled replies with the setting that holds now.
func (s *comServer) settled(err error, command byte, value func(Config) byte) error {
	if err != nil {
		return err
	}
	s.reply(command, value(s.port.Config()))
	return nil
}

func (s *comServer) control(v byte) error {
	set := func(f func(bool) error, on bool) error {
		if err := s.port.Drain(); fatal(err) != nil {
			return err
		}
		return f(on)
	}
	var err error
	switch v {
	case controlNoFlow, controlSoftwareFlow, controlHardwareFlow:
		// Both directions: ports have one setting for them.
		err = s.configure(true, func(c *Config) { c.Flow = FlowControl(v - controlNoFlow) })
	case controlBreakOn, controlBreakOff:
		if err = set(s.port.SetBreak, v == controlBreakOn); err == nil {
			s.breakOn = v == controlBreakOn
		}
	case controlDTROn, controlDTROff:
		err = set(s.port.SetDTR, v == controlDTROn)
	case controlRTSOn, controlRTSOff:
		err = set(s.port.SetRTS, v == controlRTSOn)
	}
	if fatal(err) != nil {
		return err
	}
	// If a line couldn't be set or read, the answer is what it is as far as known.
	state := func(on, whenOn, whenOff byte, known bool) byte {
		if known && on != 0 || !known && err == nil && v == whenOn {
			return whenOn
		}
		return whenOff
	}
	b := func(on bool) byte {
		if on {
			return 1
		}
		return 0
	}
	switch v {
	case controlAskFlow, controlNoFlow, controlSoftwareFlow, controlHardwareFlow, controlDCDFlow, controlDSRFlow:
		s.reply(comSetControl, controlNoFlow+byte(s.port.Config().Flow))
		return nil
	case controlAskInboundFlow, controlInboundNoFlow, controlInboundSoftwareFlow, controlInboundHardwareFlow, controlDTRFlow:
		s.reply(comSetControl, controlInboundNoFlow+byte(s.port.Config().Flow))
		return nil
	case controlAskBreak, controlBreakOn, controlBreakOff:
		s.reply(comSetControl, state(b(s.breakOn), controlBreakOn, controlBreakOff, true))
		return nil
	case controlAskDTR, controlDTROn, controlDTROff, controlAskRTS, controlRTSOn, controlRTSOff:
		dtr, rts, readErr := s.port.Outputs()
		if fatal(readErr) != nil {
			return readErr
		}
		if v <= controlDTROff {
			s.reply(comSetControl, state(b(dtr), controlDTROn, controlDTROff, readErr == nil))
			return nil
		}
		s.reply(comSetControl, state(b(rts), controlRTSOn, controlRTSOff, readErr == nil))
		return nil
	}
	return nil
}

func (s *comServer) purge(v byte) error {
	if v < 1 || v > 3 {
		return nil
	}
	rx, tx := v&1 != 0, v&2 != 0
	if err := fatal(s.port.Purge(rx, tx)); err != nil {
		return err
	}
	if rx {
		s.mu.Lock()
		s.held = nil
		s.resumed.Broadcast()
		s.mu.Unlock()
	}
	s.reply(comPurgeData, v)
	return nil
}

// telnetHandler gets the parts of a Telnet stream in order.
type telnetHandler interface {
	data([]byte) error
	option(verb, option byte) error
	suboption([]byte) error
}

// telnetParser takes a stream apart, wherever its chunks begin and end.
type telnetParser struct {
	state parserState
	verb  byte
	sub   []byte
	long  bool // sub is longer than any that we know
}

type parserState byte

const (
	inData     parserState = iota
	afterIAC               // IAC
	afterVerb              // IAC WILL, WONT, DO or DONT
	inSub                  // IAC SB ...
	afterIACIn             // IAC SB ... IAC
)

func (p *telnetParser) parse(chunk []byte, h telnetHandler) error {
	// The first bytes of chunk up to n are data not handed over yet; it only
	// shrinks, so there is room.
	n := 0
	flush := func() error {
		if n == 0 {
			return nil
		}
		err := h.data(chunk[:n])
		n = 0
		return err
	}
	for i := 0; i < len(chunk); i++ {
		c := chunk[i]
		switch p.state {
		case inData:
			if c == telnetIAC {
				p.state = afterIAC
				continue
			}
			chunk[n] = c
			n++
		case afterIAC:
			p.state = inData
			switch c {
			case telnetIAC:
				chunk[n] = telnetIAC
				n++
			case telnetWILL, telnetWONT, telnetDO, telnetDONT:
				p.state, p.verb = afterVerb, c
			case telnetSB:
				p.state, p.sub, p.long = inSub, p.sub[:0], false
			}
			// Others, such as NOP, mean nothing to a serial port.
		case afterVerb:
			p.state = inData
			if err := flush(); err != nil {
				return err
			}
			if err := h.option(p.verb, c); err != nil {
				return err
			}
		case inSub:
			if c == telnetIAC {
				p.state = afterIACIn
				continue
			}
			p.add(c)
		case afterIACIn:
			switch c {
			case telnetIAC:
				p.state = inSub
				p.add(c)
			case telnetSE:
				p.state = inData
				if err := flush(); err != nil {
					return err
				}
				if p.long {
					continue
				}
				if err := h.suboption(p.sub); err != nil {
					return err
				}
			default:
				// Cut short by another command, which counts.
				p.state = afterIAC
				i--
			}
		}
	}
	return flush()
}

func (p *telnetParser) add(c byte) {
	if len(p.sub) >= maxSuboption {
		p.long = true
		return
	}
	p.sub = append(p.sub, c)
}
