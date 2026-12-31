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
	"github.com/Work-Fort/Scope/go/scope/internal/oidc"
	"github.com/Work-Fort/Scope/go/scope/internal/webview"
)

// renewalSettings is a file next to the app's other settings, with the issuers of CA
// certificates and all that the app trusts about them (docs/hardware-key.md). Only the
// user can replace it, with a file chosen in the system's own dialog. A page can open that
// dialog, but can't say which file.
const renewalSettings = "certificate-renewal.json"

// renewalSettingsLimit is far more than the certificates of many forts need.
const renewalSettingsLimit = 4 << 20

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
			return nil, errors.New("the file couldn't be opened")
		}
		if len(paths) == 0 {
			return nil, nil
		}
		if len(paths) > 1 { // each would replace the one before
			return nil, hardwarekey.Rejected("choose only one file")
		}
		if err := r.replace(paths[0]); err != nil {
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
		p := pinnedIssuer{Fort: i.Fort, Issuer: i.Issuer, Shown: fortKey(i.Fort) == shown && r.byFort[shown] != nil}
		for _, k := range i.Keys {
			p.Keys = append(p.Keys, k.Label)
		}
		all = append(all, p)
	}
	return all
}

// replace takes over the settings in the file at path, or changes nothing. The page sees
// the errors, so they say nothing about a file that isn't one with settings.
func (r *renewals) replace(path string) error {
	text, err := readSettings(path)
	if err != nil {
		slog.Warn("the certificate renewal settings weren't imported", "error", err)
		return errors.New("the renewal settings can't be read")
	}
	issuers, err := hardwarekey.ReadRenewalIssuers(text)
	if err != nil {
		return err
	}
	forts := map[string]bool{}
	for _, i := range issuers {
		forts[fortKey(i.Fort)] = true
	}
	if len(issuers) == 0 || len(forts) != len(issuers) {
		return hardwarekey.Rejected("the renewal settings aren't complete")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.Busy() { // with the pins that it showed
		return hardwarekey.Rejected("another renewal isn't finished yet")
	}
	if err := writeSettings(r.Config, text); err != nil {
		slog.Warn("the certificate renewal settings weren't saved", "error", err)
		return hardwarekey.ErrStorage
	}
	r.use(issuers)
	return nil
}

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
		err = errors.New("the file is too large")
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
	return picked(ctx, "Import renewal pins", webview.PickFiles)
}
