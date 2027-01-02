// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"context"
	"fmt"

	"github.com/godbus/dbus/v5"
)

// session is one login, as systemd-logind has it.
type session struct {
	uid    uint32
	user   string
	class  string
	kind   string // "wayland", "x11", "tty" or another
	remote bool
	state  string
	tty    string
}

// here: somebody is signed in at the computer itself. A locked screen counts, and SSH alone
// doesn't.
func (s session) here() bool {
	return !s.remote && (s.class == "user" || s.class == "user-early") && s.state != "closing" && (s.kind == "wayland" || s.kind == "x11" || s.kind == "mir" || s.kind == "tty")
}

const login = "org.freedesktop.login1"

// loginSessions fails when nobody can tell. That doesn't mean that nobody is signed in.
func loginSessions(ctx context.Context) ([]session, error) {
	bus, err := dbus.ConnectSystemBus(dbus.WithContext(ctx))
	if err != nil {
		return nil, fmt.Errorf("who is signed in isn't known: %w", err)
	}
	defer bus.Close()
	var listed []struct {
		ID   string
		UID  uint32
		User string
		Seat string
		Path dbus.ObjectPath
	}
	if err := bus.Object(login, "/org/freedesktop/login1").CallWithContext(ctx, login+".Manager.ListSessions", 0).Store(&listed); err != nil {
		return nil, fmt.Errorf("who is signed in isn't known: %w", err)
	}
	var out []session
	for _, l := range listed {
		var p map[string]dbus.Variant
		if err := bus.Object(login, l.Path).CallWithContext(ctx, "org.freedesktop.DBus.Properties.GetAll", 0, login+".Session").Store(&p); err != nil {
			if e, ok := err.(dbus.Error); ok && e.Name == "org.freedesktop.DBus.Error.UnknownObject" {
				continue // it ended just now
			}
			return nil, fmt.Errorf("who is signed in isn't known: %w", err)
		}
		s := session{uid: l.UID, user: l.User}
		s.class, _ = p["Class"].Value().(string)
		s.kind, _ = p["Type"].Value().(string)
		s.remote, _ = p["Remote"].Value().(bool)
		s.state, _ = p["State"].Value().(string)
		s.tty, _ = p["TTY"].Value().(string)
		out = append(out, s)
	}
	return out, nil
}
