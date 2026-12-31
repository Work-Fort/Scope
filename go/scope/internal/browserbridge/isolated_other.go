// SPDX-License-Identifier: Apache-2.0

//go:build !linux && !darwin

package browserbridge

import "context"

// Supported: Launch can work on this system.
const Supported = false

// Sweep has nothing to delete, as Launch makes nothing.
func (l Launcher) Sweep() error { return nil }

// Launch needs a way to hand Chrome its pipes, which on Windows are not the
// file descriptors 3 and 4.
func (l Launcher) Launch(context.Context) (*Browser, error) { return nil, ErrUnsupported }
