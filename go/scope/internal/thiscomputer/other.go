// SPDX-License-Identifier: Apache-2.0

//go:build !linux

package thiscomputer

import (
	"context"
	"errors"

	"github.com/Work-Fort/Scope/go/scope/internal/deviceipc"
)

const supported = false

func (c *Computer) init() {
	c.o.authorize = func(context.Context, []byte, func(deviceipc.EnrollAnswer)) error {
		return errors.New("Linux only for now")
	}
}

// Run has nothing to follow here.
func (c *Computer) Run(context.Context) {}

func (c *Computer) refresh() {}
