// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey/screen"
	"github.com/Work-Fort/Scope/go/scope/internal/oidc"
	"github.com/Work-Fort/Scope/go/scope/internal/webview"
)

// renewalSettings is a file next to the app's other settings, with the issuers of CA
// certificates and all that the app trusts about them (docs/hardware-key.md). Only the
// user can replace it, with a file chosen in the system's own dialog and confirmed in a
// native window. A page can open that dialog, but can't say which file, or confirm it.
const renewalSettings = "certificate-renewal.json"

// renewalSettingsLimit is far more than the certificates of many forts need.
const renewalSettingsLimit = 4 << 20

// importTitle is of the file dialog and of the confirmation, also on its button.
const importTitle = "Import renewal pins"

const (
	renewalPins       = "certificate_renewal_pins"
	importRenewalPins = "certificate_renewal_import"
)

var renewalCommands = []string{renewalPins, importRenewalPins}

type renewalOptions struct {
	Config, Data string // folders
	Browse       func(url string) error
	// Fort is the address of the fort on the screen.
	Fort func(context.Context) string
	// Pick asks the user for the file to import. The dialog also lets the user choose none
	// or several.
	Pick func(context.Context) ([]string, error)
	// Confirm shows the user the issuers of the file, outside of all web content, and asks
	// whether to use them. replaces: in place of the pins in use. Not asked: a hardware-key
	// window is open.
	Confirm func(issuers []hardwarekey.RenewalIssuer, replaces bool) (agreed, asked bool)
	// Busy: a hardware-key request is on the screen.
	Busy func() bool
}

// renewals are the issuers of the settings, and the connections to them.
type renewals struct {
	renewalOptions
	ctx context.Context // ends all calls

	// mu is held while a request opens, so none opens with pins that are being replaced.
	mu      sync.RWMutex
	issuers []hardwarekey.RenewalIssuer
	byFort  map[string]*hardwarekey.Renewal
}

// pinnedIssuer is what a page learns about an issuer: names, and nothing to sign in with.
type pinnedIssuer struct {
	Fort   string   `json:"fort"`
	Issuer string   `json:"issuer"`
	Keys   []string `json:"keys"`
	// Shown: it is the one of the fort on the screen, and can renew.
	Shown bool `json:"shown"`
	// Open: its fort is the one on the screen. Without Shown, it can't renew.
	Open bool `json:"open"`
}

func fortKey(address string) string { return strings.TrimRight(address, "/") }

// openRenewals has no issuers if there are no settings, or if they aren't right.
func openRenewals(ctx context.Context, o renewalOptions) *renewals {
	r := &renewals{renewalOptions: o, ctx: ctx}
	text, err := os.ReadFile(filepath.Join(o.Config, renewalSettings))
	if errors.Is(err, fs.ErrNotExist) {
		return r
	}
	var issuers []hardwarekey.RenewalIssuer
	if err == nil {
		issuers, err = hardwarekey.ReadRenewalIssuers(text)
	}
	if err != nil {
		slog.Warn("no certificate renewal: its settings weren't read", "error", err)
		return r
	}
	r.use(issuers)
	return r
}

func (r *renewals) use(issuers []hardwarekey.RenewalIssuer) {
	r.issuers, r.byFort = issuers, map[string]*hardwarekey.Renewal{}
	journal, err := hardwarekey.OpenFileJournal(filepath.Join(r.Data, "hardware-key"))
	if err != nil {
		slog.Warn("no certificate renewal", "error", err)
		return
	}
	client := oidc.New()
	for _, i := range issuers {
		if strings.HasPrefix(i.API, "http://") || strings.HasPrefix(i.IdentityIssuer, "http://") {
			slog.Warn("the certificate renewal of a fort isn't encrypted", "fort", i.Fort)
		}
		api := oidc.Resource{IssuerURL: i.IdentityIssuer, ClientID: i.ClientID, RedirectURI: i.RedirectURI, Audience: i.Audience, Scopes: i.Scopes}
		renewal, err := hardwarekey.NewRenewal(r.ctx, hardwarekey.RenewalOptions{Issuer: i, Journal: journal, Clock: hardwarekey.SystemClock,
			Token: func(ctx context.Context) (string, error) {
				token, err := client.ResourceToken(ctx, api, r.Browse)
				if err != nil {
					slog.Warn("no sign-in for the certificate renewal", "error", err)
				}
				return token, err
			}})
		if err != nil {
			slog.Warn("no certificate renewal", "fort", i.Fort, "error", err)
			continue
		}
		r.byFort[fortKey(i.Fort)] = renewal
	}
}

// shown is the renewal of the fort on the screen, or nil. Only within guard.
func (r *renewals) shown(ctx context.Context) *hardwarekey.Renewal {
	return r.byFort[fortKey(r.Fort(ctx))]
}

// guard keeps the pins as they are while f answers.
func (r *renewals) guard(f invoke) invoke {
	return func(ctx context.Context, command string, args json.RawMessage) (any, error) {
		r.mu.RLock()
		defer r.mu.RUnlock()
		return f(ctx, command, args)
	}
}

// invoke answers renewalCommands. Neither takes an argument.
func (r *renewals) invoke(ctx context.Context, command string, _ json.RawMessage) (any, error) {
	if command == importRenewalPins {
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
	return r.pins(ctx), nil
}

func (r *renewals) pins(ctx context.Context) []pinnedIssuer {
	r.mu.RLock()
	defer r.mu.RUnlock()
	shown, all := fortKey(r.Fort(ctx)), []pinnedIssuer{}
	for _, i := range r.issuers {
		p := pinnedIssuer{Fort: i.Fort, Issuer: i.Issuer, Open: fortKey(i.Fort) == shown}
		p.Shown = p.Open && r.byFort[shown] != nil
		for _, k := range i.Keys {
			p.Keys = append(p.Keys, k.Label)
		}
		all = append(all, p)
	}
	return all
}

// notImported is for the user to read, but the page sees it too: why says nothing about a
// file that isn't one with settings.
func (r *renewals) notImported(why string) error {
	r.mu.RLock()
	defer r.mu.RUnlock()
	text := "The file wasn't imported: " + why + "."
	if len(r.issuers) > 0 {
		text += " Your existing pins are still in use."
	}
	return errors.New(text)
}

// replace takes over the settings in the file at path once the user has confirmed them, or
// changes nothing.
func (r *renewals) replace(path string) (bool, error) {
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
		forts[fortKey(i.Fort)] = true
	}
	if len(issuers) == 0 {
		return false, r.notImported("it has no issuers")
	}
	if len(forts) != len(issuers) {
		return false, r.notImported("it has more than one issuer for the same Fort")
	}
	r.mu.RLock()
	replaces := len(r.issuers) > 0
	r.mu.RUnlock()
	// Not under the lock: the user may take their time.
	if agreed, asked := r.Confirm(issuers, replaces); !asked {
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
func (r *renewals) save(text []byte, issuers []hardwarekey.RenewalIssuer) (done bool, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Busy() {
		return false, nil
	}
	if err := writeSettings(r.Config, text); err != nil {
		return false, err
	}
	r.use(issuers)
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
	text, err := io.ReadAll(io.LimitReader(f, renewalSettingsLimit+1))
	if err == nil && len(text) > renewalSettingsLimit {
		err = errTooLarge
	}
	return text, err
}

// writeSettings replaces the file in one step, readable for the user only.
func writeSettings(folder string, text []byte) error {
	if err := os.MkdirAll(folder, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(folder, renewalSettings+".*.tmp") // 0600
	if err != nil {
		return err
	}
	_, err = f.Write(text)
	if err = errors.Join(err, f.Sync(), f.Close()); err == nil {
		err = os.Rename(f.Name(), filepath.Join(folder, renewalSettings))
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

func pickRenewalPins(ctx context.Context) ([]string, error) {
	return picked(ctx, importTitle, webview.PickFiles)
}

func confirmRenewalPins(s screen.Screen) func([]hardwarekey.RenewalIssuer, bool) (agreed, asked bool) {
	return func(issuers []hardwarekey.RenewalIssuer, replaces bool) (agreed, asked bool) {
		return screen.Confirm(s, hardwarekey.ReviewRenewalIssuers(importTitle, issuers, replaces))
	}
}
