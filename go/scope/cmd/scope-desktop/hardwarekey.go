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

// mainRenewal is the certificate renewal of the fort on the screen, if it has one.
type mainRenewal interface {
	Status(context.Context) (word hardwarekey.Status, ok bool)
	ShowMain(context.Context) (ok bool)
}

// hardwareKeys returns what answers them. The folder is private to the app. It remembers
// which requests were carried out. renewals are of the forts' CA certificates.
func hardwareKeys(folder string, renewals mainRenewal, source hardwarekey.BindingSource, show func(*hardwarekey.Ceremony, hardwarekey.RequestID)) (invoke, error) {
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
		// For a fort without a renewal it is a request like any other, and no service has it.
		if id == hardwarekey.RenewalRequest {
			if command == "hardware_key_status" {
				if word, ok := renewals.Status(ctx); ok {
					return word, nil
				}
			} else if renewals.ShowMain(ctx) {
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
