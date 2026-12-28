// SPDX-License-Identifier: Apache-2.0

//go:build !windows && !(cgo && ((linux && !android) || darwin))

package device

import "github.com/Work-Fort/Scope/go/scope/internal/hardwarekey"

type card struct{ hardwarekey.APDUTransport }

func (card) Close() {}

func openCard() (*card, error) {
	return nil, hardwarekey.Unsupported("smart cards in this build")
}
