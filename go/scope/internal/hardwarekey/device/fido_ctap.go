// SPDX-License-Identifier: Apache-2.0

//go:build !windows

package device

import "github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"

func withFIDO(_ uintptr, work func(hardwarekey.Key) error) error {
	reports, err := openHID()
	if err != nil {
		return err
	}
	defer reports.Close()
	key, err := hardwarekey.OpenCTAPHID(reports)
	if err != nil {
		return err
	}
	return work(hardwarekey.Key{FIDO: key})
}
