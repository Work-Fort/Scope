// SPDX-License-Identifier: Apache-2.0

//go:build !(linux || darwin || windows)

package toast

import (
	"context"
	"errors"
)

type none struct{}

func newSystem() system { return none{} }

var errNone = errors.New("desktop notifications are not supported on this platform")

func (none) show(context.Context, message, func(end)) (uint32, error) { return 0, errNone }
func (none) pins() bool                                               { return false }
func (none) close(context.Context, uint32) error                      { return errNone }
func (none) stop()                                                    {}
