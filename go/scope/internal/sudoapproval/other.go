// SPDX-License-Identifier: Apache-2.0

//go:build !linux

package sudoapproval

import "context"

// The root service exists only for Linux.
const supported = false

func newNotifier(context.Context, func(func()), func(ToastEvent)) Notifier { return nil }

func (h *hub) stayConnected(context.Context) {}
