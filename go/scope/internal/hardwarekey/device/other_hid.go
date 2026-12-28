// SPDX-License-Identifier: Apache-2.0

//go:build !windows && !linux && !(cgo && darwin)

package device

import "github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"

type noHID struct{ hardwarekey.HIDReports }

func (noHID) Close() {}

func openHID() (*noHID, error) {
	return nil, hardwarekey.Unsupported("security keys in this build")
}
