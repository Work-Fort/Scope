// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey/screen"
	"github.com/Work-Fort/Scope/go/scope/internal/oidc"
)

// hardwareKeyCommands are all that the page can do with hardware keys: name a request,
// and read one word about it. The rest happens on native screens (docs/hardware-key.md).
var hardwareKeyCommands = []string{"hardware_key_open", "hardware_key_status"}

// hardwareKeys returns what answers them. The folder is private to the app. It remembers
// which requests were carried out. renewal is that of the fort on the screen, or nil.
func hardwareKeys(folder string, renewal func(context.Context) *hardwarekey.Renewal, source hardwarekey.BindingSource, show func(*hardwarekey.Ceremony, hardwarekey.RequestID), showRenewal func(*hardwarekey.Renewal)) (invoke, error) {
	journal, err := hardwarekey.OpenFileJournal(filepath.Join(folder, "hardware-key"))
	if err != nil {
		return nil, err
	}
	pinned := hardwarekey.Pinned{Formats: []hardwarekey.DocumentFormat{hardwarekey.AgeJSON{}}}
	ceremony := hardwarekey.New(source, journal, hardwarekey.SystemClock, pinned)
	return func(ctx context.Context, command string, args json.RawMessage) (any, error) {
		var in struct{ RequestID string }
		if json.Unmarshal(args, &in) != nil {
			return nil, errors.New("invalid arguments")
		}
		id, err := hardwarekey.ParseRequestID(in.RequestID)
		if err != nil {
			var e hardwarekey.Error
			errors.As(err, &e)
			return nil, errors.New(e.Code)
		}
		// A fort without an issuer in the settings has no renewals: it is a request like
		// any other, and no service has it.
		if id == hardwarekey.RenewalRequest {
			if r := renewal(ctx); r != nil {
				if command == "hardware_key_status" {
					return r.Status(), nil
				}
				showRenewal(r)
				return nil, nil
			}
		}
		if command == "hardware_key_status" {
			return ceremony.Status(id), nil
		}
		// Whoever asked learns only whether the ID could be one.
		show(ceremony, id)
		return nil, nil
	}, nil
}

func showHardwareKey(c *hardwarekey.Ceremony, id hardwarekey.RequestID) {
	screen.Show(screen.Native{}, c, id)
}

func showRenewal(r *hardwarekey.Renewal) { screen.ShowRenewal(screen.Native{}, r) }

// renewalSettings is a file next to the app's other settings, with the issuers of CA
// certificates and all that the app trusts about them (docs/hardware-key.md). Nothing that
// a page or a fort sends can change it.
const renewalSettings = "certificate-renewal.json"

// renewals are the settings' issuers by the address of their fort.
type renewals map[string]*hardwarekey.Renewal

// openRenewals returns none if there are no settings, or if they aren't right. ctx ends
// all calls.
func openRenewals(ctx context.Context, config, data string, browse func(url string) error) renewals {
	text, err := os.ReadFile(filepath.Join(config, renewalSettings))
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	var issuers []hardwarekey.RenewalIssuer
	if err == nil {
		issuers, err = hardwarekey.ReadRenewalIssuers(text)
	}
	if err != nil {
		slog.Warn("no certificate renewal: its settings weren't read", "error", err)
		return nil
	}
	journal, err := hardwarekey.OpenFileJournal(filepath.Join(data, "hardware-key"))
	if err != nil {
		slog.Warn("no certificate renewal", "error", err)
		return nil
	}
	all, client := renewals{}, oidc.New()
	for _, i := range issuers {
		if strings.HasPrefix(i.API, "http://") || strings.HasPrefix(i.IdentityIssuer, "http://") {
			slog.Warn("the certificate renewal of a fort isn't encrypted", "fort", i.Fort)
		}
		api := oidc.Resource{IssuerURL: i.IdentityIssuer, ClientID: i.ClientID, RedirectURI: i.RedirectURI, Audience: i.Audience, Scopes: i.Scopes}
		r, err := hardwarekey.NewRenewal(ctx, hardwarekey.RenewalOptions{Issuer: i, Journal: journal, Clock: hardwarekey.SystemClock,
			Token: func(ctx context.Context) (string, error) {
				token, err := client.ResourceToken(ctx, api, browse)
				if err != nil {
					slog.Warn("no sign-in for the certificate renewal", "error", err)
				}
				return token, err
			}})
		if err != nil {
			slog.Warn("no certificate renewal", "fort", i.Fort, "error", err)
			continue
		}
		all[strings.TrimRight(i.Fort, "/")] = r
	}
	return all
}
