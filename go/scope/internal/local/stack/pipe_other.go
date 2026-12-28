// SPDX-License-Identifier: Apache-2.0

//go:build !windows

package stack

import (
	"context"
	"net"
)

func pipeSupported() error { return Failed("named pipes exist only on Windows") }

func dialPipe(context.Context, string) (net.Conn, error) { return nil, pipeSupported() }
