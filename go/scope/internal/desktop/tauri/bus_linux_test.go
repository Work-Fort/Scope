// SPDX-License-Identifier: Apache-2.0

package tauri

import (
	"testing"

	"github.com/godbus/dbus/v5"
)

func noBus(t *testing.T) bool {
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		return true
	}
	conn.Close()
	return false
}
