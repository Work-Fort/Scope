// SPDX-License-Identifier: Apache-2.0

package printerbridge

import (
	"context"
	"errors"
	"io"
	"strings"
	"time"

	"github.com/Work-Fort/Replicator/pkg/driver"
	"github.com/Work-Fort/Replicator/pkg/driver/bambu"
	"github.com/Work-Fort/Replicator/pkg/driver/cc2"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// Printer.Driver in the file, and for the texts of the windows.
const (
	driverCC2   = "elegoo_cc2"
	driverBambu = "bambu_lan"
)

const modelCC2 = "Elegoo Centauri Carbon 2"

// bambuModels are Bambu Lab's printers: what they announce themselves as, how their serial
// numbers begin if the maker says so, and what they are called.
var bambuModels = []struct{ code, serial, name string }{
	{"3DPrinter-X1-Carbon", "00M", "X1 Carbon"}, {"BL-P001", "", "X1 Carbon"}, {"3DPrinter-X1", "", "X1"}, {"BL-P002", "", "X1"}, {"C13", "03W", "X1E"},
	{"C11", "01S", "P1P"}, {"C12", "01P", "P1S"}, {"N7", "22E", "P2S"}, {"N1", "030", "A1 mini"}, {"N2S", "039", "A1"}, {"N9", "", "A2L"}, {"N6", "", "X2D"},
	{"O1D", "094", "H2D"}, {"O1E", "", "H2D Pro"}, {"O1S", "093", "H2S"}, {"O1C", "", "H2C"}, {"O1C2", "", "H2C"},
}

// bambuModel is the maker and the model. Nothing of what was announced is in it, as anybody
// on the network can announce anything.
func bambuModel(code, serialNumber string) string {
	for _, m := range bambuModels {
		if m.code == code {
			return "Bambu Lab " + m.name
		}
	}
	for _, m := range bambuModels {
		if m.serial != "" && strings.HasPrefix(serialNumber, m.serial) {
			return "Bambu Lab " + m.name
		}
	}
	return "Bambu Lab"
}

func (p printer) bambu() bool { return p.Driver == driverBambu }

// model is the maker and the model, for people.
func (p printer) model() string {
	if p.bambu() {
		return bambuModel(p.Model, p.Serial)
	}
	return modelCC2
}

func (p printer) wireDriver() wire.PrinterDriver {
	if p.bambu() {
		return wire.PrinterBambuLab
	}
	return wire.PrinterElegooCC2
}

// pending is a command that was written to the printer.
type pending interface{ Wait(context.Context) error }

// device is a driver of Replicator's, of whatever maker. The errors of its commands are for
// driver.Reply.
type device interface {
	Run(ctx context.Context, onLink func(*wire.PrinterLink, error), onTelemetry func(*wire.PrinterTelemetry))
	Link() *wire.PrinterLink
	Host() string
	// Give hands over a command, but for an upload.
	Give(*wire.PrinterCommand) (pending, error)
	Upload(ctx context.Context, gen uint64, r io.Reader, filename string, size int64) error
}

// maker is what the drivers have in common. P is the driver's own type for a command.
type maker[P pending] interface {
	Link() *wire.PrinterLink
	Host() string
	SetAutoRefill(gen uint64, on bool) (P, error)
	Start(gen uint64, c *wire.PrinterStart) (P, error)
	Pause(gen uint64) (P, error)
	Resume(gen uint64) (P, error)
	Cancel(gen uint64) (P, error)
	EmergencyStop(gen uint64) (P, error)
	Upload(ctx context.Context, gen uint64, r io.Reader, filename string, size int64) error
}

type made[P pending] struct {
	maker[P]
	run func(context.Context, func(*wire.PrinterLink, error), func(*wire.PrinterTelemetry))
}

func (m made[P]) Run(ctx context.Context, onLink func(*wire.PrinterLink, error), onTelemetry func(*wire.PrinterTelemetry)) {
	m.run(ctx, onLink, onTelemetry)
}

func (m made[P]) Give(c *wire.PrinterCommand) (pending, error) {
	gen := c.GetLocalLinkGen()
	var p P
	var err error
	switch {
	case c.GetSetAutoRefill() != nil:
		p, err = m.SetAutoRefill(gen, c.GetSetAutoRefill().GetEnabled())
	case c.GetStart() != nil:
		p, err = m.Start(gen, c.GetStart())
	case c.GetPause() != nil:
		p, err = m.Pause(gen)
	case c.GetResume() != nil:
		p, err = m.Resume(gen)
	case c.GetCancel() != nil:
		p, err = m.Cancel(gen)
	case c.GetEmergencyStop() != nil:
		p, err = m.EmergencyStop(gen)
	default:
		err = driver.Invalid("not a command that this version knows")
	}
	if err != nil {
		return nil, err
	}
	return p, nil
}

// newDevice returns the driver for p. It sends code only to the printer that was paired: a
// Centauri Carbon 2 by its serial number, a Bambu Lab printer by its certificate, without
// which there is no driver. mayWrite is asked right before each write. retry is the wait
// before the second attempt, 0 for the usual one.
func (b *Bridge) newDevice(p printer, code string, retry time.Duration, mayWrite func() bool) (device, error) {
	if p.bambu() {
		c := b.o.bambu
		c.Host, c.PinnedSerial, c.PinnedCertSHA256, c.PinnedSPKISHA256 = p.Host, p.Serial, p.CertSHA256, p.SPKISHA256
		c.AccessCode, c.ClientID, c.AllowControl = code, p.ClientID, mayWrite
		if retry > 0 {
			c.ReconnectInterval = retry
		}
		d, err := bambu.New(c)
		if err != nil {
			return nil, err
		}
		return made[*bambu.Pending]{d, func(ctx context.Context, onLink func(*wire.PrinterLink, error), onTelemetry func(*wire.PrinterTelemetry)) {
			d.Run(ctx, bambu.Handler{OnLink: onLink, OnTelemetry: onTelemetry})
		}}, nil
	}
	c := b.o.driver
	c.Host, c.PinnedSerial, c.AccessCode, c.ClientID, c.AllowControl = p.Host, p.Serial, code, p.ClientID, mayWrite
	if retry > 0 {
		c.ReconnectInterval = retry
	}
	d, err := cc2.New(c)
	if err != nil {
		return nil, err
	}
	return made[*cc2.Pending]{d, func(ctx context.Context, onLink func(*wire.PrinterLink, error), onTelemetry func(*wire.PrinterTelemetry)) {
		d.Run(ctx, cc2.Handler{OnLink: onLink, OnTelemetry: onTelemetry})
	}}, nil
}

// pairTimeout is how long a Bambu Lab printer has to show its certificate.
const pairTimeout = 5 * time.Second

// pairBambu reads which printer is at host, and its certificate, without the access code.
// serialNumber is the one that it must have, or "". What it returns is trusted only once the
// user's window saves it.
func (b *Bridge) pairBambu(ctx context.Context, host, serialNumber string) (bambu.Pairing, error) {
	ctx, cancel := context.WithTimeout(ctx, pairTimeout)
	defer cancel()
	return bambu.Pair(ctx, host, serialNumber, bambu.PairOptions{MQTTPort: b.o.bambu.MQTTPort})
}

// identify asks what is at host which printer it is, without the access code. Each maker's
// printers have their own way to say that, so it tries both at once.
func (b *Bridge) identify(ctx context.Context, host string) (printer, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	b.mu.Lock()
	heard := b.heard[host]
	b.mu.Unlock()
	type answer struct {
		p   printer
		err error
	}
	answers := make(chan answer, 2)
	go func() {
		who, err := cc2.ProbeHost(ctx, host, b.o.driver.Discovery)
		if err == nil && who.SerialNumber == "" {
			err = ErrNotFound
		}
		answers <- answer{printer{Driver: driverCC2, Host: who.Host, Serial: who.SerialNumber}, err}
	}()
	go func() {
		// The printer that the user chose in the list, if it was there.
		who, err := b.pairBambu(ctx, host, heard.SerialNumber)
		answers <- answer{printer{Driver: driverBambu, Host: host, Serial: who.SerialNumber, Model: heard.Model, CertSHA256: who.CertSHA256, SPKISHA256: who.SPKISHA256}, err}
	}()
	for range cap(answers) {
		if a := <-answers; a.err == nil {
			return a.p, nil
		}
	}
	return printer{}, ErrNotFound // without the causes, which have the address
}

// Find asks the local network for printers for a few seconds, and listens for those that
// announce themselves. It sends no credential.
func (b *Bridge) Find(ctx context.Context) ([]Found, error) {
	var bambus []bambu.DiscoveredPrinter
	var bambuErr error
	listened := make(chan struct{})
	go func() {
		defer close(listened)
		ctx, cancel := context.WithTimeout(ctx, b.o.timing.listen)
		defer cancel()
		bambus, bambuErr = bambu.Discover(ctx, b.o.bambu.Discovery)
	}()
	asking, cancel := context.WithTimeout(ctx, b.o.timing.find)
	defer cancel()
	cc2s, cc2Err := cc2.Discover(asking, b.o.driver.Discovery)
	<-listened

	out := []Found{}
	heard := map[string]bambu.DiscoveredPrinter{}
	for _, p := range bambus {
		if _, twice := heard[p.Host]; !twice {
			heard[p.Host] = p
			out = append(out, Found{Host: p.Host, Name: p.Name, Model: bambuModel(p.Model, p.SerialNumber), Driver: driverBambu})
		}
	}
	for _, p := range cc2s {
		if p.SerialNumber != "" {
			out = append(out, Found{Host: p.Host, Name: p.Name, Model: modelCC2, Driver: driverCC2})
		}
	}
	b.mu.Lock()
	b.heard = heard
	b.mu.Unlock()
	if cc2Err != nil && bambuErr != nil {
		return out, errors.Join(cc2Err, bambuErr)
	}
	for maker, err := range map[string]error{driverCC2: cc2Err, driverBambu: bambuErr} {
		if err != nil { // the other maker's printers can still be added
			b.o.Log.Warn("3D printers: one kind can't be looked for", "driver", maker, "error", err)
		}
	}
	return out, nil
}
