// SPDX-License-Identifier: Apache-2.0

// Package notify reads the services' notification streams into the store.
package notify

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/netx"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

// ErrRefused: the service answered 401, so it doesn't take the token.
var ErrRefused = errors.New("token refused")

// Event is one change to show. Exactly one field is set.
type Event struct {
	Notification *domain.Notification
	Read         *domain.NotificationsRead
	Badge        *Badge
}

// Badge is a service's current open-action count. It is never stored.
type Badge struct {
	Service string `json:"service"`
	Count   uint64 `json:"count"`
}

// Options of a subscription; zero values are the defaults.
type Options struct {
	Token string
	Since int64 // replay what came after this upstream ID; 0: nothing
	// Ping is the keepalive interval (60 s), Pong the longest silence (150 s).
	Ping, Pong time.Duration
	// Delay asks the service to hold notifications back, in case they are read
	// elsewhere. Critical ones skip it.
	Delay time.Duration
	// Moved is told of a new replay cursor, after what it covers was stored and
	// before the event of it goes out.
	Moved func(cursor int64)
}

// Subscriber applies notification frames to the store.
type Subscriber struct{ Store domain.Store }

func subscribeURL(raw string, o Options) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", errors.New("invalid ws url")
	}
	q := u.Query()
	secs := func(d time.Duration) string { return strconv.Itoa(int(d.Seconds())) + "s" }
	if o.Since > 0 {
		q.Set("since", strconv.FormatInt(o.Since, 10))
	}
	q.Set("ping_interval", secs(o.Ping))
	q.Set("pong_timeout", secs(o.Pong))
	if o.Delay > 0 {
		q.Set("delay", secs(o.Delay))
	}
	q.Set("dismiss", "true") // tell us when the user has seen a message
	u.RawQuery = q.Encode()
	return u.String(), nil
}

// Subscribe reads one connection until it ends or ctx does, and returns the
// replay cursor to go on from (0: none).
func (s *Subscriber) Subscribe(ctx context.Context, service, wsURL string, o Options, on func(Event)) (int64, error) {
	if o.Ping == 0 {
		o.Ping = 60 * time.Second
	}
	if o.Pong == 0 {
		o.Pong = 150 * time.Second
	}
	target, err := subscribeURL(wsURL, o)
	if err != nil {
		return o.Since, err
	}
	h := http.Header{}
	if o.Token != "" {
		h.Set("Authorization", "Bearer "+o.Token)
	}
	if o.Since > 0 {
		h.Set("Last-Event-ID", strconv.FormatInt(o.Since, 10))
	}
	ws, resp, err := netx.Dialer().DialContext(ctx, target, h)
	if err != nil {
		if resp != nil && resp.StatusCode == http.StatusUnauthorized {
			return o.Since, fmt.Errorf("ws connect error: %w", ErrRefused)
		}
		if resp != nil {
			return o.Since, fmt.Errorf("ws connect error: status %d", resp.StatusCode)
		}
		return o.Since, fmt.Errorf("ws connect error: %w", err)
	}
	defer ws.Close()
	defer context.AfterFunc(ctx, func() { ws.Close() })()

	var mu sync.Mutex // guards writes and the cursor
	cur := newCursor(o.Since, o.Delay)
	send := func(kind string) error {
		ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
		return ws.WriteMessage(websocket.TextMessage, wire.Keepalive(kind))
	}
	done := make(chan struct{})
	defer close(done)
	go func() {
		t := time.NewTicker(o.Ping)
		defer t.Stop()
		for {
			select {
			case <-done:
				return
			case <-t.C:
				mu.Lock()
				cur.pingSent(time.Now())
				err := send("ping")
				mu.Unlock()
				if err != nil {
					ws.Close()
					return
				}
			}
		}
	}()
	alive := func() { ws.SetReadDeadline(time.Now().Add(o.Pong)) }
	pong := ws.PingHandler()
	ws.SetPingHandler(func(data string) error { alive(); return pong(data) })
	ws.SetPongHandler(func(string) error { alive(); return nil })

	// A frame that came is stored whole, also when ctx ends meanwhile: the cursor
	// moves past it.
	storing, moved := context.WithoutCancel(ctx), o.Since
	for {
		alive()
		kind, data, err := ws.ReadMessage()
		if err != nil {
			var timeout interface{ Timeout() bool }
			mu.Lock()
			defer mu.Unlock()
			if errors.As(err, &timeout) && timeout.Timeout() {
				return cur.last, fmt.Errorf("notification websocket silent for %s", o.Pong)
			}
			return cur.last, nil
		}
		if ctx.Err() != nil {
			return moved, nil
		}
		if kind != websocket.TextMessage {
			continue
		}
		f, err := parse(data)
		if err != nil {
			slog.Warn("bad notification frame", "service", service, "error", err)
			continue
		}
		mu.Lock()
		switch {
		case f.kind == "pong":
			cur.pongReceived()
		case f.kind == "ping":
			send("pong")
		case f.notification != nil && f.notification.SourceID != nil:
			// Unstorable and duplicate deliveries move the cursor too.
			cur.received(*f.notification.SourceID, f.notification.Urgency == domain.Critical, time.Now())
		}
		last := cur.last
		mu.Unlock()
		e := s.apply(storing, service, f)
		if last > moved {
			if moved = last; o.Moved != nil {
				o.Moved(last)
			}
		}
		if e != nil {
			on(*e)
		}
	}
}

// ApplyFrame applies one frame received elsewhere (Android's service owns its
// sockets). nil: nothing to show.
func (s *Subscriber) ApplyFrame(ctx context.Context, service string, text []byte) *Event {
	f, err := parse(text)
	if err != nil {
		slog.Warn("bad notification frame", "service", service, "error", err)
		return nil
	}
	return s.apply(ctx, service, f)
}

type frame struct {
	kind         string // ping, pong, dismiss, badge, or anything else
	notification *domain.Notification
	upTo         int64
	channel      domain.SourceChannel
	badge        *uint64
}

func parse(data []byte) (*frame, error) {
	o, err := wire.ParseObject(data)
	if err != nil {
		return nil, err
	}
	f := &frame{kind: o.String("type")}
	switch f.kind {
	case "ping", "pong":
		return f, nil
	case "badge":
		if n, ok := wire.BadgeCount(o); ok {
			f.badge = &n
		}
		return f, nil
	case "dismiss":
		d, err := wire.Dismissed(o)
		if err != nil {
			return nil, err
		}
		f.upTo, _ = strconv.ParseInt(strings.TrimSpace(d.UpToId), 10, 64)
		f.channel = domain.SourceChannel{Name: strings.TrimSpace(d.Channel), UUID: strings.TrimSpace(d.ChannelUuid)}
		return f, nil
	}
	n, err := wire.Notification(o)
	if err != nil {
		return nil, err
	}
	// Keep "" and omitted apart, as the sender meant them.
	keep := func(key, v string) *string {
		if !o.Has(key) {
			return nil
		}
		return &v
	}
	title := keep("title", n.Title)
	if title == nil && o["type"] == nil {
		// ProtoJSON omits an empty title: name it by its source, as on Android.
		if t := n.From; n.Channel != "" {
			t = "#" + n.Channel
			title = &t
		} else if t != "" {
			title = &t
		}
	}
	if title == nil {
		return f, nil // some other frame
	}
	out := &domain.Notification{
		Title: *title, Body: keep("body", n.Body), Urgency: domain.UrgencyFromWire(n.Urgency), Route: keep("route", n.Route),
		CreatedAt: domain.Time{Time: time.Now().UTC()}, SourceChannel: keep("channel", n.Channel), SourceChannelUUID: keep("channel_uuid", n.ChannelUuid),
		Sound: domain.SanitizeSoundKey(n.Sound),
	}
	if n.SentAt != nil {
		out.CreatedAt.Time = n.SentAt.AsTime()
	}
	if id, err := strconv.ParseInt(strings.TrimSpace(n.Id), 10, 64); err == nil {
		out.SourceID = &id
	}
	f.notification = out
	return f, nil
}

func (s *Subscriber) apply(ctx context.Context, service string, f *frame) *Event {
	switch f.kind {
	case "ping", "pong":
		return nil
	case "badge":
		if f.badge == nil {
			return nil
		}
		return &Event{Badge: &Badge{service, *f.badge}}
	case "dismiss":
		if f.upTo <= 0 || f.channel == (domain.SourceChannel{}) {
			return nil
		}
		ids, err := s.Store.MarkReadBySource(ctx, service, f.channel, f.upTo)
		if err != nil {
			slog.Warn("dismiss not applied", "service", service, "error", err)
		}
		if err != nil || len(ids) == 0 {
			return nil
		}
		return &Event{Read: &domain.NotificationsRead{ReadIDs: ids}}
	}
	n := f.notification
	if n == nil {
		return nil
	}
	n.Service = service
	src := source{id: n.SourceID}
	if n.SourceChannel != nil {
		src.channel = *n.SourceChannel
	}
	if n.SourceChannelUUID != nil {
		src.uuid = *n.SourceChannelUUID
	}
	n.Route = resolveRoute(service, n.Route, src)
	level, _ := s.Store.Preference(ctx, service)
	id, isNew, err := s.Store.InsertNotificationIfNew(ctx, *n)
	switch {
	case err != nil:
		slog.Warn("notification not stored", "service", service, "error", err)
	case !isNew:
		return nil // a replay
	default:
		n.ID = &id
	}
	if level == domain.Mute {
		return nil
	}
	return &Event{Notification: n}
}
