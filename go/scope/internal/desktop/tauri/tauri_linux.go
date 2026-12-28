// SPDX-License-Identifier: Apache-2.0

package tauri

import (
	"fmt"
	"os"
	"strings"

	"github.com/godbus/dbus/v5"
)

const busInterface = "org.SingleInstance.DBus"

type service struct{ second func([]string) }

// ExecuteCallback is what a second start of the Tauri app calls.
func (s service) ExecuteCallback(args []string, _ string) *dbus.Error {
	go s.second(args)
	return nil
}

// claim takes a name on the session's bus.
func claim(id string, second func([]string)) (func(), error) {
	name := id + ".SingleInstance"
	path := dbus.ObjectPath("/" + strings.NewReplacer(".", "/", "-", "_").Replace(name))
	// A connection of its own: the name goes with it, also after a crash.
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		return nil, err
	}
	fail := func(err error) (func(), error) { conn.Close(); return nil, err }
	if err := conn.Export(service{second}, path, busInterface); err != nil {
		return fail(err)
	}
	reply, err := conn.RequestName(name, dbus.NameFlagDoNotQueue)
	if err != nil {
		return fail(err)
	}
	if reply == dbus.RequestNameReplyPrimaryOwner {
		return func() { conn.Close() }, nil
	}
	if err := conn.Object(name, path).Call(busInterface+".ExecuteCallback", 0, os.Args, workingDir()).Err; err != nil {
		return fail(fmt.Errorf("the Tauri app doesn't answer: %w", err))
	}
	return fail(ErrRunning)
}
