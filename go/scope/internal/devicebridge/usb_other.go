// SPDX-License-Identifier: Apache-2.0

//go:build !linux && !windows

package devicebridge

import "context"

// USB is not available here; macOS would need IOKit, through cgo.
type USB struct{}

func NewUSB() *USB { return &USB{} }

func (*USB) List() ([]LocalDevice, error)               { return nil, ErrUnsupported }
func (*USB) Open(context.Context, string) (Link, error) { return nil, ErrUnsupported }
func (*USB) HeldByOther(string) (by Holder, held, known bool) {
	return Holder{}, false, false
}
