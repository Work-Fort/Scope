// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/godbus/dbus/v5"
)

const (
	notifyServer = "org.freedesktop.Notifications"
	notifyPath   = "/org/freedesktop/Notifications"
	// notifyTimeout: a server that hangs counts as none.
	notifyTimeout = 5 * time.Second
)

// shownAs is a notification as its server knows it. A restarted server counts from the
// start again, so the ID alone could be somebody else's.
type shownAs struct {
	server string // its unique name on the bus
	id     uint32
}

// caller is the session bus.
type caller interface {
	// call sends a method call to server and stores the answer in out.
	call(ctx context.Context, server, method string, out []any, args ...any) error
	alive() bool
	close()
}

// notifier has one goroutine that owns all toasts, so that showing, closing and clicks
// never overtake each other.
type notifier struct {
	report   func(ToastEvent)
	connect  func(ctx context.Context) (caller, <-chan *dbus.Signal, error)
	commands *queue[func(context.Context)]

	// Only for the goroutine.
	bus     caller
	signals <-chan *dbus.Signal
	shown   map[Key]shownAs
}

func newNotifier(ctx context.Context, start func(func()), report func(ToastEvent)) Notifier {
	n := &notifier{report: report, connect: connectSession, commands: newQueue[func(context.Context)](), shown: map[Key]shownAs{}}
	start(func() { n.run(ctx) })
	return n
}

func (n *notifier) Show(t Toast) {
	n.commands.put(func(ctx context.Context) {
		buttons, err := n.show(ctx, t)
		if err != nil {
			slog.Warn("sudo approvals: no notification", "err", err)
		}
		if !buttons {
			n.report(ToastEvent{Key: t.Key})
		}
	})
}

func (n *notifier) Close(key Key) {
	n.commands.put(func(ctx context.Context) {
		if s, ok := n.shown[key]; ok {
			delete(n.shown, key)
			n.closeShown(ctx, s)
		}
	})
}

func (n *notifier) run(ctx context.Context) {
	defer n.lost()
	for {
		select {
		case <-ctx.Done():
			return
		case <-n.commands.more:
			for _, f := range n.commands.take() {
				f(ctx)
			}
		case s, ok := <-n.signals:
			if !ok {
				n.lost()
				continue
			}
			n.onSignal(ctx, s)
		}
	}
}

// lost: the session bus is gone. The next toast looks for it again.
func (n *notifier) lost() {
	if n.bus != nil {
		n.bus.close()
	}
	n.bus, n.signals = nil, nil
	clear(n.shown)
}

// show returns whether the toast has its buttons.
func (n *notifier) show(ctx context.Context, t Toast) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, notifyTimeout)
	defer cancel()
	if n.bus != nil && !n.bus.alive() {
		n.lost()
	}
	if n.bus == nil {
		bus, signals, err := n.connect(ctx)
		if err != nil {
			return false, err
		}
		n.bus, n.signals = bus, signals
	}
	var able []string
	// By its well-known name, which starts it if need be. The rest goes to exactly the
	// server that is there now: the ID that it answers with is worth nothing elsewhere.
	if err := n.bus.call(ctx, notifyServer, notifyServer+".GetCapabilities", []any{&able}); err != nil {
		return false, err
	}
	var server string
	if err := n.bus.call(ctx, "org.freedesktop.DBus", "org.freedesktop.DBus.GetNameOwner", []any{&server}, notifyServer); err != nil {
		return false, err
	}
	can := func(what string) bool {
		for _, a := range able {
			if a == what {
				return true
			}
		}
		return false
	}
	body := t.Body
	if can("body-markup") {
		body = markup.Replace(body)
	}
	actions := []string{}
	if can("actions") {
		for _, a := range t.Actions {
			actions = append(actions, a.Name, a.Label)
		}
	}
	var replaces uint32
	if old := n.shown[t.Key]; old.server == server {
		replaces = old.id
	}
	timeout := int32(-1)
	if t.Critical {
		timeout = 0
	}
	var id uint32
	if err := n.bus.call(ctx, server, notifyServer+".Notify", []any{&id}, "WorkFort", replaces, "workfort", t.Title, body, actions,
		hints(t.Critical, t.Silent), timeout); err != nil {
		return false, err
	}
	n.shown[t.Key] = shownAs{server, id}
	return len(actions) > 0, nil
}

func hints(critical, silent bool) map[string]dbus.Variant {
	urgency := byte(1)
	if critical {
		urgency = 2
	}
	h := map[string]dbus.Variant{"urgency": dbus.MakeVariant(urgency), "desktop-entry": dbus.MakeVariant("workfort")}
	if silent {
		h["suppress-sound"] = dbus.MakeVariant(true)
	} else if critical {
		h["sound-name"] = dbus.MakeVariant("dialog-warning")
	}
	return h
}

func (n *notifier) closeShown(ctx context.Context, s shownAs) {
	if n.bus == nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, notifyTimeout)
	defer cancel()
	if err := n.bus.call(ctx, s.server, notifyServer+".CloseNotification", nil, s.id); err != nil {
		slog.Debug("sudo approvals: closing a notification", "err", err)
	}
}

func (n *notifier) onSignal(ctx context.Context, s *dbus.Signal) {
	if s.Path != notifyPath || len(s.Body) != 2 {
		return
	}
	id, ok := s.Body[0].(uint32)
	action := ""
	switch s.Name {
	case notifyServer + ".ActionInvoked":
		a, isString := s.Body[1].(string)
		action, ok = a, ok && isString && a != ""
	case notifyServer + ".NotificationClosed":
	default:
		return
	}
	if !ok {
		return
	}
	// Anyone on the bus can send such a signal; the bus says who it was.
	for key, shown := range n.shown {
		if shown != (shownAs{s.Sender, id}) {
			continue
		}
		delete(n.shown, key)
		// Closing it only puts the request off: it stays in the list.
		if action != "" {
			n.closeShown(ctx, shown) // not every server takes it down after a click
			n.report(ToastEvent{Key: key, Action: action})
		}
		return
	}
}

// session is the user's bus.
type session struct{ conn *dbus.Conn }

func connectSession(ctx context.Context) (caller, <-chan *dbus.Signal, error) {
	conn, err := dbus.SessionBusPrivateNoAutoStartup(dbus.WithSignalHandler(dbus.NewSequentialSignalHandler()))
	if err != nil {
		return nil, nil, err
	}
	stop := context.AfterFunc(ctx, func() { conn.Close() }) // a bus that hangs
	signals := make(chan *dbus.Signal, 16)
	if err = conn.Auth(nil); err == nil {
		if err = conn.Hello(); err == nil {
			conn.Signal(signals)
			err = conn.AddMatchSignalContext(ctx, dbus.WithMatchSender(notifyServer), dbus.WithMatchInterface(notifyServer),
				dbus.WithMatchObjectPath(notifyPath))
		}
	}
	if !stop() && err == nil {
		err = errors.New("the session bus doesn't answer")
	}
	if err != nil {
		conn.Close()
		return nil, nil, err
	}
	return session{conn}, signals, nil
}

func (s session) call(ctx context.Context, server, method string, out []any, args ...any) error {
	path := dbus.ObjectPath(notifyPath)
	if server == "org.freedesktop.DBus" {
		path = "/org/freedesktop/DBus"
	}
	c := s.conn.Object(server, path).CallWithContext(ctx, method, 0, args...)
	if c.Err != nil || out == nil {
		return c.Err
	}
	return c.Store(out...)
}

func (s session) alive() bool { return s.conn.Connected() }
func (s session) close()      { s.conn.Close() }
