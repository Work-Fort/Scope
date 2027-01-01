// SPDX-License-Identifier: Apache-2.0

// Package printerbridge connects 3D printers on the user's own network to the Replicator
// of a fort (workfort.replicator.v1, bridge.proto). The printer's driver runs here, and
// Replicator can ask for its seven verbs only: there is no way to reach another address,
// port or function through the bridge.
//
// What stays on this computer: the printer's address, its serial number, its certificate's
// fingerprint and its access code. What the user decides: whether a printer is shared, which is off at first, and
// whether the fort may move it, which is off whenever sharing starts.
package printerbridge

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/Work-Fort/Replicator/pkg/driver/bambu"
	"github.com/Work-Fort/Replicator/pkg/driver/cc2"
	"github.com/gorilla/websocket"
)

const (
	// Service is the fort's service that the printers are connected to, and
	// SocketSuffix the end of its WebSocket's path, as the service advertises it.
	Service      = "replicator"
	SocketSuffix = "/bridge"
)

// State is how a printer's connection is, for the user.
type State string

const (
	Off        State = "off"
	Connecting State = "connecting"
	Connected  State = "connected"
	// The printer's side.
	PrinterOffline State = "printer_offline"
	PrinterCode    State = "printer_access_code" // missing, or the printer refuses it
	PrinterBusy    State = "printer_busy"        // too many programs are connected to it
	PrinterChanged State = "printer_changed"     // another device has its address, or it another certificate
	// DeveloperModeOff: all is connected, and the user lets the fort move the printer, which
	// takes no command before its Developer Mode is on.
	DeveloperModeOff State = "developer_mode_off"
	// The fort's side.
	FortOffline State = "fort_offline"
	SignedOut   State = "signed_out"
	NoService   State = "no_service"
	NotAllowed  State = "not_allowed" // or the printer is somebody else's there
	Replaced    State = "replaced"    // by another connection of the user for this printer
)

// Status is for the main page, which runs the interfaces of the fort's services. It has
// nothing that the fort must not know.
type Status struct {
	Printers []PrinterStatus `json:"printers"`
}

type PrinterStatus struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	// Model is the maker and the model, as the bridge knows them.
	Model        string `json:"model"`
	Shared       bool   `json:"shared"`
	AllowControl bool   `json:"allow_control"`
	State        State  `json:"state"`
	Fort         string `json:"fort,omitempty"`
	FortName     string `json:"fort_name,omitempty"`
	// Bridged: the fort has the printer from this computer, as far as is known. State alone
	// doesn't tell, as what is wrong with the printer comes first there.
	Bridged bool `json:"bridged,omitempty"`
	// UntrustedStorage: the last file was at an address on a private network that the
	// user has not trusted.
	UntrustedStorage bool `json:"untrusted_storage,omitempty"`
}

// StatusEvent has a Status.
const StatusEvent = "workfort://printers-status"

// Secrets keep the access codes: the system's keychain.
type Secrets interface {
	Get(key string) (value string, ok bool, err error)
	Set(key, value string) error
	Delete(key string) error
}

type Options struct {
	// Dir has printers.json.
	Dir     string
	Secrets Secrets
	// Dial connects to Replicator's WebSocket in a fort, signed in.
	Dial func(ctx context.Context, fort string) (*websocket.Conn, error)
	// SignedIn tells whether the user is signed in to a fort. It is asked again and again
	// while connected, so it must not ask the fort anything.
	SignedIn func(ctx context.Context, fort string) bool
	// HasService tells whether a fort has a Replicator that printers can be connected to.
	HasService func(ctx context.Context, fort string) bool
	// FortName is what the user calls a fort.
	FortName func(fort string) string
	// Emit sends the main page StatusEvent.
	Emit func(event string, detail any)
	Log  *slog.Logger

	timing timing     // tests are faster,
	driver cc2.Config // and their printers are elsewhere
	bambu  bambu.Config
}

type Bridge struct {
	o Options

	// saving keeps the file, the printers and their lines in the same order.
	saving sync.Mutex

	mu       sync.Mutex
	printers []printer
	lines    map[string]*line // of the shared printers, once Run was called
	trials   map[string]*trial
	heard    map[string]bambu.DiscoveredPrinter // by address, in the last search
	ctx      context.Context                    // Run's; nil before it
	broken   error                              // the file can't be read, and must not be replaced
}

// New reads the printers; nothing else happens before Run.
func New(o Options) *Bridge {
	if o.Log == nil {
		o.Log = slog.Default()
	}
	if o.Emit == nil {
		o.Emit = func(string, any) {}
	}
	if o.FortName == nil {
		o.FortName = func(fort string) string { return fort }
	}
	if o.timing == (timing{}) {
		o.timing = defaultTiming
	}
	b := &Bridge{o: o, lines: map[string]*line{}, trials: map[string]*trial{}}
	b.printers, b.broken = readPrinters(o.Dir)
	if b.broken != nil {
		o.Log.Error("3D printers: none are shared", "error", b.broken)
	}
	return b
}

// Run keeps the shared printers connected until ctx ends, and returns once every
// connection is closed.
func (b *Bridge) Run(ctx context.Context) {
	b.saving.Lock()
	b.mu.Lock()
	b.ctx = ctx
	printers := slices.Clone(b.printers)
	b.mu.Unlock()
	for _, p := range printers {
		if p.Shared {
			b.start(p)
		}
	}
	b.saving.Unlock()
	<-ctx.Done()
	b.saving.Lock() // from here on nothing starts
	defer b.saving.Unlock()
	b.mu.Lock()
	lines := b.lines
	b.lines = map[string]*line{}
	b.mu.Unlock()
	for _, l := range lines {
		l.close()
	}
}

// start connects a printer. The caller holds saving.
func (b *Bridge) start(p printer) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.ctx == nil || b.ctx.Err() != nil || b.lines[p.ID] != nil {
		return
	}
	b.lines[p.ID] = b.newLine(b.ctx, p)
}

// stop ends a printer's connections, to the fort and to the printer, also that of an
// access code that is being tried, and returns when they are closed. The caller holds
// saving.
func (b *Bridge) stop(id string) {
	b.mu.Lock()
	l, t := b.lines[id], b.trials[id]
	delete(b.lines, id)
	delete(b.trials, id)
	b.mu.Unlock()
	if t != nil {
		t.cancel()
		<-t.done
	}
	if l != nil {
		l.close()
	}
}

func (b *Bridge) find(id string) (printer, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	i := slices.IndexFunc(b.printers, func(p printer) bool { return p.ID == id })
	if i < 0 {
		return printer{}, false
	}
	return b.printers[i], true
}

// keep replaces a printer, or adds it, and saves that. The caller holds saving.
func (b *Bridge) keep(p printer) error {
	return b.save(func(list []printer) []printer {
		if i := slices.IndexFunc(list, func(o printer) bool { return o.ID == p.ID }); i >= 0 {
			list[i] = p
			return list
		}
		return append(list, p)
	})
}

// save changes the list here even when the file can't be written, which the error says:
// what the user turned off is off.
func (b *Bridge) save(edit func([]printer) []printer) error {
	b.mu.Lock()
	b.printers = edit(slices.Clone(b.printers))
	list, broken := b.printers, b.broken
	b.mu.Unlock()
	defer b.changed()
	if broken != nil {
		return broken
	}
	return writePrinters(b.o.Dir, list)
}

func (b *Bridge) changed() { b.o.Emit(StatusEvent, b.Status()) }

func (b *Bridge) Status() Status {
	b.mu.Lock()
	defer b.mu.Unlock()
	s := Status{Printers: []PrinterStatus{}}
	for _, p := range b.printers {
		out := PrinterStatus{ID: p.ID, Name: p.Name, Model: p.model(), Shared: p.Shared, AllowControl: p.Control, State: Off}
		if p.Shared {
			out.Fort, out.FortName, out.State = p.Fort, b.o.FortName(p.Fort), Connecting
			out.Bridged = true
			if l := b.lines[p.ID]; l != nil {
				out.State, out.UntrustedStorage, out.Bridged = l.status()
			}
		}
		s.Printers = append(s.Printers, out)
	}
	return s
}

// Share connects a printer to fort, which can't move it until AllowControl. Sharing it
// again with the same fort changes nothing.
func (b *Bridge) Share(id, fort string) error {
	b.saving.Lock()
	defer b.saving.Unlock()
	p, ok := b.find(id)
	if !ok {
		return ErrNoPrinter
	}
	if p.Shared && p.Fort == fort {
		return nil
	}
	b.stop(id)
	p.Shared, p.Fort, p.Control = true, fort, false
	if err := b.keep(p); err != nil {
		// Not shared now, as it would not be after a restart.
		p.Shared = false
		b.keep(p)
		return fmt.Errorf("the printer is not shared: %w", err)
	}
	b.start(p)
	b.changed()
	return nil
}

// Unshare ends the connections at once, to the fort and to the printer, and takes control
// back. A print that is under way goes on.
func (b *Bridge) Unshare(id string) error {
	b.saving.Lock()
	defer b.saving.Unlock()
	return b.unshare(id)
}

func (b *Bridge) unshare(id string) error {
	p, ok := b.find(id)
	if !ok {
		return ErrNoPrinter
	}
	b.stop(id)
	p.Shared, p.Control = false, false
	return b.keep(p)
}

// UnshareWhere unshares the printers of the forts that gone is true for.
func (b *Bridge) UnshareWhere(gone func(fort string) bool) {
	b.saving.Lock()
	defer b.saving.Unlock()
	b.mu.Lock()
	printers := slices.Clone(b.printers)
	b.mu.Unlock()
	for _, p := range printers {
		if p.Shared && gone(p.Fort) {
			if err := b.unshare(p.ID); err != nil {
				b.o.Log.Warn("3D printers: a printer's fort was removed, which was not saved", "printer_id", p.ID, "error", err)
			}
		}
	}
}

// AllowControl lets fort move the printer. fort is the one that the user was asked about:
// it fails with ErrNotShared if the printer is shared with another one, or not at all.
// storage are the addresses on the user's own network that files may come from.
func (b *Bridge) AllowControl(id, fort string, storage []string) error {
	storage, err := storageAddresses(storage)
	if err != nil {
		return err
	}
	b.saving.Lock()
	defer b.saving.Unlock()
	p, ok := b.find(id)
	switch {
	case !ok:
		return ErrNoPrinter
	case !p.Shared || p.Fort != fort:
		return ErrNotShared
	}
	p.Control, p.Storage = true, storage
	if err := b.keep(p); err != nil {
		p.Control = false
		b.keep(p)
		return fmt.Errorf("the printer is still read-only: %w", err)
	}
	b.control(p)
	return nil
}

// DenyControl makes the printer read-only at once. An upload that is under way stops.
func (b *Bridge) DenyControl(id string) error {
	b.saving.Lock()
	defer b.saving.Unlock()
	p, ok := b.find(id)
	if !ok {
		return ErrNoPrinter
	}
	p.Control = false
	b.control(p)
	return b.keep(p)
}

func (b *Bridge) control(p printer) {
	b.mu.Lock()
	l := b.lines[p.ID]
	b.mu.Unlock()
	if l != nil {
		l.setControl(p.Control, p.Storage)
		b.changed()
	}
}

// Remove forgets a printer and its access code.
func (b *Bridge) Remove(id string) error {
	b.saving.Lock()
	defer b.saving.Unlock()
	if _, ok := b.find(id); !ok {
		return ErrNoPrinter
	}
	b.stop(id)
	err := b.save(func(list []printer) []printer {
		return slices.DeleteFunc(list, func(p printer) bool { return p.ID == id })
	})
	return errors.Join(err, b.o.Secrets.Delete(secretKey(id)))
}

// Found is a printer on the network. It is for the window where the user adds one, never
// for the main page.
type Found struct {
	Host string `json:"host"`
	Name string `json:"name"`
	// Model is the maker and the model.
	Model  string `json:"model"`
	Driver string `json:"driver"`
}

// Add pairs the printer at host, from then on known by its serial number, and a Bambu Lab
// printer by its certificate. It is asked for these without the access code. It is not
// shared. A printer that is paired already keeps its ID, and gets the new name, address and
// access code, but never another certificate: that is for ConnectAgain.
func (b *Bridge) Add(ctx context.Context, host, name, code string) error {
	if code == "" {
		return ErrAccessCode
	}
	p, err := b.identify(ctx, host)
	if err != nil {
		return err
	}
	if name, err = checkName(name, host, p.Serial, code); err != nil {
		return err
	}
	p.ID, p.ClientID, p.Name = newPrinterID(), newClientID(), name
	b.saving.Lock()
	defer b.saving.Unlock()
	b.mu.Lock()
	if b.broken != nil {
		defer b.mu.Unlock()
		return b.broken
	}
	if i := slices.IndexFunc(b.printers, func(o printer) bool { return o.Driver == p.Driver && o.Serial == p.Serial }); i >= 0 {
		now := p
		p = b.printers[i]
		if p.CertSHA256 != now.CertSHA256 || p.SPKISHA256 != now.SPKISHA256 {
			b.mu.Unlock()
			return ErrOther
		}
		p.Name, p.Host = now.Name, now.Host
		if now.Model != "" {
			p.Model = now.Model
		}
	}
	b.mu.Unlock()
	if _, err := b.newDevice(p, code, 0, nil); err != nil {
		return err // not a serial number, or not an access code
	}
	if err := b.o.Secrets.Set(secretKey(p.ID), code); err != nil {
		return err
	}
	b.stop(p.ID)
	if err := b.keep(p); err != nil {
		return err
	}
	if p.Shared {
		b.start(p)
		b.changed()
	}
	return nil
}

// Asked is what a window about one printer shows.
type Asked struct {
	ID, Name, Driver string
	Model            string // the maker and the model
	State            State
	// Shared, and with which fort.
	Shared         bool
	Fort, FortName string
	Bridged        bool // as in PrinterStatus
	Control        bool
	Storage        []string
}

func (b *Bridge) Ask(id string) (Asked, error) {
	p, ok := b.find(id)
	if !ok {
		return Asked{}, ErrNoPrinter
	}
	out := Asked{ID: id, Name: p.Name, Driver: p.Driver, Model: p.model(), State: Off, Shared: p.Shared, Control: p.Control, Storage: p.Storage}
	if p.Shared {
		out.Fort, out.FortName = p.Fort, b.o.FortName(p.Fort)
	}
	for _, s := range b.Status().Printers {
		if s.ID == id {
			out.State, out.Bridged = s.State, s.Bridged
		}
	}
	return out, nil
}

// AskFor is Ask when fort's interface asked. That is a request and no more: it is refused
// unless the user is signed in to fort and it has the printer from this computer.
func (b *Bridge) AskFor(ctx context.Context, id, fort string) (Asked, error) {
	ask, err := b.Ask(id)
	if err != nil {
		return Asked{}, err
	}
	if !ask.Bridged || ask.Fort != fort || !b.o.SignedIn(ctx, fort) {
		return Asked{}, ErrNotBridged
	}
	return ask, nil
}

// moved saves where the printer was found. Not while saving is held by who waits for l.
func (b *Bridge) moved(id, host string) {
	if !b.saving.TryLock() {
		return // it is found again the next time
	}
	defer b.saving.Unlock()
	if p, ok := b.find(id); ok && p.Host != host {
		p.Host = host
		if err := b.keep(p); err != nil {
			b.o.Log.Warn("3D printers: the printer's new address was not saved", "printer_id", id, "error", err)
		}
	}
}

// timing is shorter in tests.
type timing struct {
	// find is how long printers are asked for, and listen how long those are listened for
	// that announce themselves every few seconds.
	find, listen time.Duration
	// try is how long an access code is tried at most, and retry the wait before the
	// second attempt.
	try, retry time.Duration
	// display is the shortest time between two reports that differ only in what is
	// shown, and same the longest without one: Replicator takes a report for a minute.
	display, same time.Duration
	// beat is after how long without a message Replicator hears that Scope is there, and
	// silence how long nothing of it may be heard.
	beat, silence          time.Duration
	minBackoff, maxBackoff time.Duration
	healthy, recheck       time.Duration
}

var defaultTiming = timing{find: 4 * time.Second, listen: bambu.DefaultDiscoveryTimeout, try: 20 * time.Second, retry: time.Second, display: 2 * time.Second, same: 20 * time.Second, beat: 25 * time.Second, silence: time.Minute,
	minBackoff: 2 * time.Second, maxBackoff: time.Minute, healthy: 30 * time.Second, recheck: 10 * time.Second}
