// SPDX-License-Identifier: Apache-2.0

// Package carenewal renews the CA certificates of the user's forts with a hardware key. It
// finds out how each fort's are renewed, keeps what the user agreed to, and opens the
// native windows (docs/hardware-key.md).
package carenewal

import (
	"cmp"
	"context"
	"crypto/x509"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"maps"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey/screen"
	"github.com/Work-Fort/Scope/go/scope/internal/host"
	"github.com/Work-Fort/Scope/go/scope/internal/oidc"
	"github.com/Work-Fort/Scope/go/scope/internal/server"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// importedFile is next to the app's other settings, with the issuers of CA certificates and
// all that the app trusts about them (docs/hardware-key.md). Only the user can replace it,
// with a file chosen in the system's own dialog and confirmed in a native window. A page
// can open that dialog, but can't say which file, or confirm it. For a fort that is in it,
// it counts instead of what the fort says.
const importedFile = "certificate-renewal.json"

// confirmedFile has what forts said about their renewal, was verified, and was confirmed by
// the user in a native window. Only the app writes it.
const confirmedFile = "certificate-renewal-confirmed.json"

// settingsLimit is far more than the certificates of many forts need.
const settingsLimit = 4 << 20

// ImportTitle is of the file dialog and of the confirmation, also on its button.
const ImportTitle = "Import renewal pins"

// The commands of the page.
const (
	list        = "certificate_renewal_pins"
	discover    = "certificate_renewal_discover"
	openOne     = "certificate_renewal_open"
	importPins  = "certificate_renewal_import"
	asksAtOnce  = 8
	discoveryAt = "/api/discovery"
	servicesAt  = "/api/services"
)

// Commands of the page. [Renewals.Invoke] answers them.
var Commands = []string{list, discover, openOne, importPins}

// Changed is the event for the page: the list may have changed. Its detail is a [News], or nil.
const Changed = "workfort:certificate-renewal"

// News is what the page tells the user, wherever they are in the app.
type News struct {
	// What is "signed" (the key has nothing more to do) or "installed".
	What string `json:"what"`
	// NotAfter is when the first of the installed certificates ends, in Unix seconds.
	NotAfter int64 `json:"not_after,omitempty"`
}

// Options of Renewals. Only Trusted and FollowEvery may be left out.
type Options struct {
	Config, Data string // folders
	Browse       func(url string) error
	// Forts are the user's forts, and Main the name of the one that the app shows.
	Forts func(context.Context) ([]host.KnownFort, error)
	Main  func() string
	// Ask reads a path of a fort's Pylon, with the user's token if asUser.
	Ask func(ctx context.Context, fort, path string, asUser bool) (server.PylonAnswer, error)
	// Trusted are the roots that the app trusts. nil: the system's.
	Trusted *x509.CertPool
	Clock   hardwarekey.Clock
	// Pick asks the user for the file to import. The dialog also lets the user choose none
	// or several.
	Pick func(context.Context) ([]string, error)
	// Screen has the native windows, outside of all web content.
	Screen screen.Screen
	// Busy: a hardware-key request is on the screen.
	Busy func() bool
	Emit func(event string, detail any)
	// FollowEvery is that of [hardwarekey.RenewalOptions]. 0: as usual.
	FollowEvery time.Duration
}

// Renewals of all forts.
type Renewals struct {
	Options
	ctx     context.Context // ends all calls
	journal *hardwarekey.FileJournal

	mu       sync.RWMutex
	imported []hardwarekey.RenewalIssuer
	// The rest is by the address of the fort: see key.
	confirmed map[string]hardwarekey.DiscoveredRenewal
	found     map[string]*hardwarekey.DiscoveredRenewal // verified, in this run of the app
	active    map[string]*active                        // what the user agreed to
	follows   bool                                      // see Follow
}

type active struct {
	*hardwarekey.Renewal
	ctx  context.Context
	stop context.CancelFunc
	told int64 // the end of the certificates that the user last heard are installed
}

// Row is what a page learns about the renewal of a fort: nothing to sign in with.
type Row struct {
	Fort string `json:"fort"`
	// Name is what the user calls the fort.
	Name   string `json:"name"`
	Issuer string `json:"issuer"`
	// Imported: the user's own pins count, not what the fort says.
	Imported bool `json:"imported"`
	// State is "installing", "stopped" (the install needs the user to go on, but no key),
	// "lost" (it ended, and new signatures are needed) or "".
	State string `json:"state"`
	// Since is when the install began, in Unix seconds. Only for "installing".
	Since int64 `json:"installing_since,omitempty"`
	// NotAfter is when the first certificate ends, in Unix seconds. Left out if no
	// verified certificate says it.
	NotAfter int64 `json:"not_after,omitempty"`
}

func key(address string) string { return strings.TrimRight(address, "/") }

// Open reads the settings. What isn't right in them doesn't count.
func Open(ctx context.Context, o Options) (*Renewals, error) {
	r := &Renewals{Options: o, ctx: ctx, confirmed: map[string]hardwarekey.DiscoveredRenewal{}, found: map[string]*hardwarekey.DiscoveredRenewal{}, active: map[string]*active{}}
	var err error
	if r.journal, err = hardwarekey.OpenFileJournal(filepath.Join(o.Data, "hardware-key")); err != nil {
		return nil, err
	}
	if err := r.load(importedFile, func(text []byte) (err error) {
		r.imported, err = hardwarekey.ReadRenewalIssuers(text)
		return err
	}); err != nil {
		slog.Warn("no imported certificate renewal: its settings weren't read", "error", err)
	}
	if err := r.load(confirmedFile, r.readConfirmed); err != nil {
		slog.Warn("certificate renewals have to be confirmed again: the settings weren't read", "error", err)
	}
	r.activate()
	return r, nil
}

func (r *Renewals) load(name string, read func([]byte) error) error {
	text, err := os.ReadFile(filepath.Join(r.Config, name))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	return read(text)
}

func (r *Renewals) readConfirmed(text []byte) error {
	var all []hardwarekey.DiscoveredRenewal
	if err := json.Unmarshal(text, &all); err != nil {
		return err
	}
	for i := range all {
		if err := all[i].Issuer.Check(); err != nil || len(all[i].Ends) != len(all[i].Issuer.Profiles) {
			return errors.Join(err, errors.New("incomplete pins"))
		}
	}
	for _, d := range all {
		r.confirmed[key(d.Issuer.Fort)] = d
	}
	return nil
}

func (r *Renewals) saveConfirmed(all map[string]hardwarekey.DiscoveredRenewal) error {
	out := []hardwarekey.DiscoveredRenewal{}
	for _, d := range all {
		out = append(out, d)
	}
	slices.SortFunc(out, func(a, b hardwarekey.DiscoveredRenewal) int { return strings.Compare(a.Issuer.Fort, b.Issuer.Fort) })
	text, err := json.Marshal(out)
	if err != nil {
		return err
	}
	return writeSettings(r.Config, confirmedFile, text)
}

// activate makes the renewals of all pins that the user agreed to. Under the lock.
func (r *Renewals) activate() {
	keep := map[string]bool{}
	for i := range r.imported {
		keep[key(r.imported[i].Fort)] = true
		r.use(&r.imported[i])
	}
	for at, d := range r.confirmed {
		if !keep[at] {
			keep[at] = true
			r.use(&d.Issuer)
		}
	}
	for at, a := range r.active {
		if !keep[at] {
			a.stop()
			delete(r.active, at)
		}
	}
}

// use makes the renewal with these pins, or keeps the one that has them. Under the lock.
func (r *Renewals) use(i *hardwarekey.RenewalIssuer) *active {
	at := key(i.Fort)
	old := r.active[at]
	if old != nil && reflect.DeepEqual(*old.Pins(), *i) {
		return old
	}
	if old != nil {
		old.stop()
		delete(r.active, at)
	}
	if strings.HasPrefix(i.API, "http://") || strings.HasPrefix(i.IdentityIssuer, "http://") {
		slog.Warn("the certificate renewal of a fort isn't encrypted", "fort", i.Fort)
	}
	client := oidc.New()
	api := oidc.Resource{IssuerURL: i.IdentityIssuer, ClientID: i.ClientID, RedirectURI: i.RedirectURI, Audience: i.Audience, Scopes: i.Scopes}
	ctx, stop := context.WithCancel(r.ctx)
	renewal, err := hardwarekey.NewRenewal(ctx, hardwarekey.RenewalOptions{Issuer: *i, Journal: r.journal, Clock: r.Clock, FollowEvery: r.FollowEvery,
		Token: func(ctx context.Context) (string, error) {
			token, err := client.ResourceToken(ctx, api, r.Browse)
			if err != nil {
				slog.Warn("no sign-in for the certificate renewal", "error", err)
			}
			return token, err
		}})
	if err != nil {
		stop()
		slog.Warn("no certificate renewal", "fort", i.Fort, "error", err)
		return nil
	}
	a := &active{Renewal: renewal, ctx: ctx, stop: stop}
	r.active[at] = a
	if r.follows {
		go r.follow(at, a)
	}
	return a
}

func (r *Renewals) importedFor(at string) bool {
	return slices.ContainsFunc(r.imported, func(i hardwarekey.RenewalIssuer) bool { return key(i.Fort) == at })
}

// errNoAnswer: the fort can't be asked now, or says nothing about a renewal.
var errNoAnswer = errors.New("the fort says nothing about a certificate renewal")

// learn reads what a fort says about its renewal, and verifies it. Any error but errNoAnswer
// means that it isn't right.
func (r *Renewals) learn(ctx context.Context, f host.KnownFort) (*hardwarekey.DiscoveredRenewal, error) {
	if !f.SignedIn || f.IdentityIssuer == "" {
		return nil, errNoAnswer
	}
	services, err := r.Ask(ctx, f.Name, servicesAt, true)
	if err != nil {
		return nil, errNoAnswer
	}
	d, err := wire.FortRenewal(services.Body)
	if err != nil {
		return nil, hardwarekey.Rejected("the Fort's renewal details can't be read")
	}
	if d == nil {
		return nil, errNoAnswer
	}
	// Only its name is taken from there.
	self, name := server.PylonAnswer{}, ""
	if self, err = r.Ask(ctx, f.Name, discoveryAt, false); err == nil {
		if about, err := wire.Discovery(self.Body); err == nil {
			name = about.GetFort()
		}
	}
	return hardwarekey.VerifyRenewalDescriptor(d, hardwarekey.SelectedFort{Address: f.Address, Name: name, IdentityIssuer: f.IdentityIssuer,
		Roots: services.Roots, Trusted: r.Trusted}, r.Clock())
}

// discover asks a fort and keeps what it said, if that is right.
func (r *Renewals) discover(ctx context.Context, f host.KnownFort) (*hardwarekey.DiscoveredRenewal, error) {
	d, err := r.learn(ctx, f)
	at := key(f.Address)
	r.mu.Lock()
	defer r.mu.Unlock()
	if err != nil {
		if err != errNoAnswer {
			slog.Warn("the certificate renewal of a fort was refused", "fort", f.Address, "error", err)
			delete(r.found, at)
		}
		return nil, err
	}
	r.found[at] = d
	if a := r.active[at]; a != nil {
		a.InUse(d)
	}
	// The page shows the new dates also when the fort can't be reached any more.
	if old, ok := r.confirmed[at]; ok && !slices.Equal(old.Ends, d.Ends) && len(hardwarekey.RenewalDrift(&old.Issuer, &d.Issuer)) == 0 {
		old.Ends = d.Ends
		r.confirmed[at] = old
		if err := r.saveConfirmed(r.confirmed); err != nil {
			slog.Warn("the dates of the certificates weren't saved", "error", err)
		}
	}
	return d, nil
}

func (r *Renewals) discoverAll(ctx context.Context) error {
	forts, err := r.Forts(ctx)
	if err != nil {
		return err
	}
	var all sync.WaitGroup
	slots := make(chan struct{}, asksAtOnce)
	for _, f := range forts {
		all.Go(func() {
			slots <- struct{}{}
			defer func() { <-slots }()
			r.discover(ctx, f) // it logs what matters
		})
	}
	all.Wait()
	return nil
}

func (r *Renewals) rows(ctx context.Context) ([]Row, error) {
	forts, err := r.Forts(ctx)
	if err != nil {
		return nil, err
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	out, seen := []Row{}, map[string]bool{}
	for _, f := range forts {
		at := key(f.Address)
		if row, ok := r.row(at); ok && !seen[at] {
			row.Name, seen[at] = cmp.Or(f.Label, row.Name), true
			out = append(out, row)
		}
	}
	for _, i := range r.imported { // also for a fort that the app doesn't have
		if at := key(i.Fort); !seen[at] {
			row, _ := r.row(at)
			seen[at] = true
			out = append(out, row)
		}
	}
	return out, nil
}

// row: not ok if nothing is known about a renewal there. Under the lock.
func (r *Renewals) row(at string) (row Row, ok bool) {
	row = Row{Fort: at, Name: at}
	if u, err := url.Parse(at); err == nil && u.Host != "" {
		row.Name = u.Host
	}
	if d, has := r.confirmed[at]; has {
		ok, row.Issuer, row.NotAfter = true, d.Issuer.Issuer, d.NotAfter()
	}
	if d := r.found[at]; d != nil {
		ok, row.Issuer, row.NotAfter = true, d.Issuer.Issuer, d.NotAfter()
	}
	for _, i := range r.imported {
		if key(i.Fort) == at {
			ok, row.Issuer, row.Imported = true, i.Issuer, true
		}
	}
	if a := r.active[at]; a != nil {
		// Right after a renewal, the fort may still have the earlier certificates.
		row.NotAfter = max(row.NotAfter, a.NotAfter())
		switch {
		case a.Installing():
			row.State, row.Since = "installing", a.InstallingSince()
		case a.InstallStopped():
			row.State = "stopped"
		case a.InstallLost():
			row.State = "lost"
		}
	}
	return row, ok
}

// Invoke answers Commands.
func (r *Renewals) Invoke(ctx context.Context, command string, args json.RawMessage) (any, error) {
	switch command {
	case discover:
		if err := r.discoverAll(ctx); err != nil {
			return nil, err
		}
	case openOne:
		var in struct{ Fort string }
		if json.Unmarshal(args, &in) != nil || !r.Show(key(in.Fort)) {
			return nil, errors.New("this Fort has no certificate renewal")
		}
		return nil, nil
	case importPins: // takes no argument
		paths, err := r.Pick(ctx)
		if err != nil {
			slog.Warn("no file for the certificate renewal", "error", err)
			return nil, r.notImported("it couldn't be opened")
		}
		if len(paths) == 0 {
			return nil, nil
		}
		if len(paths) > 1 { // each would replace the one before
			return nil, r.notImported("only one file can be chosen")
		}
		if replaced, err := r.replace(paths[0]); err != nil || !replaced {
			return nil, err
		}
	}
	return r.rows(ctx)
}

// shown is the address of the fort that the app shows.
func (r *Renewals) shown(ctx context.Context) string {
	forts, _ := r.Forts(ctx)
	for _, f := range forts {
		if f.Name == r.Main() {
			return key(f.Address)
		}
	}
	return ""
}

// ShowMain opens the renewal of the fort that the app shows. false: it has none.
func (r *Renewals) ShowMain(ctx context.Context) bool { return r.Show(r.shown(ctx)) }

// Status is one word about the renewal of the fort that the app shows, if it has one.
func (r *Renewals) Status(ctx context.Context) (hardwarekey.Status, bool) {
	at := r.shown(ctx)
	r.mu.RLock()
	defer r.mu.RUnlock()
	if a := r.active[at]; a != nil {
		return a.Status(), true
	}
	_, known := r.row(at)
	return hardwarekey.StatusNone, known
}

// Show opens the native windows for the renewal of the fort at this address, whichever fort
// the app shows. false: nothing is known about a renewal there.
func (r *Renewals) Show(at string) bool {
	r.mu.RLock()
	_, known := r.row(at)
	r.mu.RUnlock()
	if !known {
		return false
	}
	screen.ShowRenewal(r.Screen, func(ctx context.Context) (*screen.RenewalPlan, error) { return r.plan(ctx, at) }, func(started *hardwarekey.Renewal, end screen.RenewalEnd) {
		r.Emit(Changed, nil)
		if end.Signed {
			r.Emit(Changed, News{What: "signed"})
		}
		r.mu.RLock()
		a := r.active[at]
		r.mu.RUnlock()
		if a == nil || a.Renewal != started {
			return
		}
		if end.Installed {
			r.installed(a)
		} else {
			go r.follow(at, a)
		}
	})
	return true
}

// Follow goes on with the installs that an earlier run of the app left, and with all later
// ones. The forts have to be there.
func (r *Renewals) Follow() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.follows = true
	for at, a := range r.active {
		go r.follow(at, a)
	}
}

// follow waits for the end of an install, if there is one. Besides the issuer it asks the
// fort: the fort's own sign-in also works after a restart.
func (r *Renewals) follow(at string, a *active) {
	if !a.Follow(a.ctx, func(ctx context.Context) {
		forts, err := r.Forts(ctx)
		if n := slices.IndexFunc(forts, func(f host.KnownFort) bool { return key(f.Address) == at }); err == nil && n >= 0 {
			r.discover(ctx, forts[n])
		}
	}) || a.ctx.Err() != nil {
		return
	}
	if a.Installing() || a.InstallStopped() || a.InstallLost() {
		r.Emit(Changed, nil)
		return
	}
	r.installed(a)
}

// installed tells the user once, whoever notices it first.
func (r *Renewals) installed(a *active) {
	ends := a.NotAfter()
	r.mu.Lock()
	told := a.told == ends
	a.told = ends
	r.mu.Unlock()
	if !told {
		r.Emit(Changed, News{What: "installed", NotAfter: ends})
	}
}

// plan asks the fort again and compares what it says with what the user agreed to. Nothing
// here asks for a token for the renewal, or says anything to its issuer.
func (r *Renewals) plan(ctx context.Context, at string) (*screen.RenewalPlan, error) {
	r.mu.RLock()
	a, imported := r.active[at], r.importedFor(at)
	r.mu.RUnlock()
	// Nothing is left to sign, so new pins would change nothing.
	if a != nil && (imported || !a.NeedsKey()) {
		return screen.Pinned(a.Renewal), nil
	}
	if imported {
		return nil, hardwarekey.ErrStorage
	}
	forts, err := r.Forts(ctx)
	if err != nil {
		return nil, hardwarekey.ErrStorage
	}
	n := slices.IndexFunc(forts, func(f host.KnownFort) bool { return key(f.Address) == at })
	if n < 0 {
		return nil, hardwarekey.Rejected("the Fort isn't on this device any more")
	}
	d, err := r.discover(ctx, forts[n])
	if err == errNoAnswer {
		if a != nil {
			return screen.Pinned(a.Renewal), nil
		}
		return nil, hardwarekey.Service("the Fort can't be reached")
	}
	if err != nil {
		return nil, err
	}
	r.mu.RLock()
	before, known := r.confirmed[at]
	r.mu.RUnlock()
	var changed []string
	if known {
		changed = hardwarekey.RenewalDrift(&before.Issuer, &d.Issuer)
	}
	p := &screen.RenewalPlan{Keys: d.Issuer.Keys, NeedsKey: true}
	asks := !known || len(changed) > 0
	if asks {
		p.Question = func(connected hardwarekey.RenewalKey) hardwarekey.Review {
			return hardwarekey.ReviewRenewal(forts[n].Label, d, connected, changed)
		}
	}
	p.Start = func() (*hardwarekey.Renewal, error) {
		r.mu.Lock()
		defer r.mu.Unlock()
		if asks {
			all := maps.Clone(r.confirmed)
			all[at] = *d
			if err := r.saveConfirmed(all); err != nil {
				slog.Warn("the certificate renewal wasn't saved", "error", err)
				return nil, hardwarekey.ErrStorage
			}
			r.confirmed = all
		}
		a := r.use(&d.Issuer)
		if a == nil {
			return nil, hardwarekey.ErrStorage
		}
		return a.Renewal, nil
	}
	return p, nil
}

// notImported is for the user to read, but the page sees it too: why says nothing about a
// file that isn't one with settings.
func (r *Renewals) notImported(why string) error {
	r.mu.RLock()
	defer r.mu.RUnlock()
	text := "The file wasn't imported: " + why + "."
	if len(r.imported) > 0 {
		text += " Your existing pins are still in use."
	}
	return errors.New(text)
}

// replace takes over the settings in the file at path once the user has confirmed them, or
// changes nothing.
func (r *Renewals) replace(path string) (bool, error) {
	const busy = "a hardware key window is still open"
	text, err := readSettings(path)
	if errors.Is(err, errTooLarge) {
		return false, r.notImported("it is too large")
	} else if err != nil {
		slog.Warn("the certificate renewal settings weren't imported", "error", err)
		return false, r.notImported("it can't be read")
	}
	issuers, err := hardwarekey.ReadRenewalIssuers(text)
	if err != nil {
		var e hardwarekey.Error
		errors.As(err, &e)
		return false, r.notImported(e.Why)
	}
	forts := map[string]bool{}
	for _, i := range issuers {
		forts[key(i.Fort)] = true
	}
	if len(issuers) == 0 {
		return false, r.notImported("it has no issuers")
	}
	if len(forts) != len(issuers) {
		return false, r.notImported("it has more than one issuer for the same Fort")
	}
	r.mu.RLock()
	replaces := len(r.imported) > 0
	r.mu.RUnlock()
	// Not under the lock: the user may take their time.
	if agreed, asked := screen.Confirm(r.Screen, hardwarekey.ReviewRenewalIssuers(ImportTitle, issuers, replaces)); !asked {
		return false, r.notImported(busy)
	} else if !agreed {
		return false, nil
	}
	if done, err := r.save(text, issuers); err != nil {
		slog.Warn("the certificate renewal settings weren't saved", "error", err)
		return false, r.notImported("it couldn't be saved")
	} else if !done {
		return false, r.notImported(busy)
	}
	return true, nil
}

// save writes and uses what the user confirmed. Not done: a request opened since then,
// with the pins that it showed.
func (r *Renewals) save(text []byte, issuers []hardwarekey.RenewalIssuer) (done bool, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Busy() {
		return false, nil
	}
	if err := writeSettings(r.Config, importedFile, text); err != nil {
		return false, err
	}
	r.imported = issuers
	r.activate()
	return true, nil
}

var errTooLarge = errors.New("the file is too large")

func readSettings(path string) ([]byte, error) {
	if info, err := os.Stat(path); err != nil {
		return nil, err
	} else if !info.Mode().IsRegular() { // reading a pipe may never end
		return nil, errors.New("not a file")
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	text, err := io.ReadAll(io.LimitReader(f, settingsLimit+1))
	if err == nil && len(text) > settingsLimit {
		err = errTooLarge
	}
	return text, err
}

// writeSettings replaces the file in one step, readable for the user only.
func writeSettings(folder, name string, text []byte) error {
	if err := os.MkdirAll(folder, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(folder, name+".*.tmp") // 0600
	if err != nil {
		return err
	}
	_, err = f.Write(text)
	if err = errors.Join(err, f.Sync(), f.Close()); err == nil {
		err = os.Rename(f.Name(), filepath.Join(folder, name))
	}
	if err != nil {
		os.Remove(f.Name())
		return err
	}
	// The new file is in place. This is only for a loss of power, and Windows can't do it.
	if d, err := os.Open(folder); err == nil {
		d.Sync()
		d.Close()
	}
	return nil
}
