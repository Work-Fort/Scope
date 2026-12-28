// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package desktop

import (
	"fmt"

	"github.com/godbus/dbus/v5"
)

// canShowIcon: the library only logs that there is no session bus.
func canShowIcon() error {
	if _, err := dbus.SessionBus(); err != nil {
		return fmt.Errorf("tray icon unavailable: %w", err)
	}
	return nil
}

func regularIcon() []byte { return regularPNG }
