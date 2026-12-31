// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"

	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"
	"github.com/Work-Fort/Scope/go/scope/internal/hardwarekey/screen"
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
