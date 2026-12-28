// SPDX-License-Identifier: Apache-2.0

package toast

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"

	"github.com/godbus/dbus/v5"
)

const (
	service = "org.freedesktop.Notifications"
	object  = "/org/freedesktop/Notifications"

	defaultAction = "default"
	// byUser is the reason of NotificationClosed for a toast the user closed.
	byUser = 2
)

// server is the desktop's notification server, over one connection of its own:
// some servers report clicks only to the connection that raised the toast.
type server struct {
	mu     sync.Mutex
	conn   *dbus.Conn // nil until the first toast, and after the bus went away
	toasts map[uint32]func(end)
}

func newSystem() system { return &server{toasts: map[uint32]func(end){}} }

func (s *server) pins() bool { return true }

// connect: the caller holds s.mu.
func (s *server) connect() error {
	if s.conn != nil && s.conn.Connected() {
		return nil
	}
	// In order, and none is dropped while a toast is raised.
	conn, err := dbus.ConnectSessionBus(dbus.WithSignalHandler(dbus.NewSequentialSignalHandler()))
	if err != nil {
		return err
	}
	if err := conn.AddMatchSignal(dbus.WithMatchSender(service), dbus.WithMatchObjectPath(object), dbus.WithMatchInterface(service)); err != nil {
		conn.Close()
		return err
	}
	signals := make(chan *dbus.Signal, 16)
	conn.Signal(signals)
	s.conn = conn
	go s.read(conn, signals)
	return nil
}

// read reports how toasts end, until the connection closes.
func (s *server) read(conn *dbus.Conn, signals <-chan *dbus.Signal) {
	for sig := range signals {
		id, how, ok := endOf(sig)
		if !ok {
			continue
		}
		s.mu.Lock()
		ended := s.toasts[id]
		delete(s.toasts, id)
		s.mu.Unlock()
		if ended != nil {
			go ended(how)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.conn == conn {
		s.conn = nil
		for _, ended := range s.toasts {
			go ended(dropped)
		}
		clear(s.toasts)
	}
}

// endOf reads a signal of the notification server.
func endOf(sig *dbus.Signal) (id uint32, how end, ok bool) {
	if sig == nil || len(sig.Body) != 2 || sig.Path != object {
		return 0, 0, false
	}
	id, ok = sig.Body[0].(uint32)
	if !ok {
		return 0, 0, false
	}
	switch sig.Name {
	case service + ".ActionInvoked":
		action, _ := sig.Body[1].(string)
		return id, clicked, action == defaultAction
	case service + ".NotificationClosed":
		if reason, _ := sig.Body[1].(uint32); reason == byUser {
			return id, dismissed, true
		}
		return id, dropped, true
	}
	return 0, 0, false
}

func hints(m message) map[string]dbus.Variant {
	h := map[string]dbus.Variant{}
	if m.critical {
		h["urgency"] = dbus.MakeVariant(byte(2))
	}
	if m.silent {
		h["suppress-sound"] = dbus.MakeVariant(true)
	} else if m.critical {
		h["sound-name"] = dbus.MakeVariant("dialog-warning")
	}
	return h
}

func (s *server) show(ctx context.Context, m message, ended func(end)) (uint32, error) {
	// Held until the toast is known, so that an early click finds it.
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.connect(); err != nil {
		return 0, fmt.Errorf("the desktop can't show notifications: %w", err)
	}
	timeout := int32(-1) // the server's
	if m.critical {
		timeout = 0 // never
	}
	icon := ""
	if exe, err := os.Executable(); err == nil {
		icon = filepath.Base(exe) // the name that the package installs it under
	}
	var id uint32
	err := s.conn.Object(service, object).CallWithContext(ctx, service+".Notify", 0,
		"WorkFort", uint32(0), icon, m.title, m.body, []string{defaultAction, "Open"}, hints(m), timeout).Store(&id)
	if err != nil {
		return 0, fmt.Errorf("the desktop can't show notifications: %w", err)
	}
	s.toasts[id] = ended
	return id, nil
}

func (s *server) close(ctx context.Context, id uint32) error {
	s.mu.Lock()
	conn := s.conn
	delete(s.toasts, id)
	s.mu.Unlock()
	if conn == nil {
		return errors.New("not connected")
	}
	return conn.Object(service, object).CallWithContext(ctx, service+".CloseNotification", 0, id).Err
}

func (s *server) stop() {
	s.mu.Lock()
	conn := s.conn
	s.conn = nil
	clear(s.toasts)
	s.mu.Unlock()
	if conn != nil {
		conn.Close()
	}
}
