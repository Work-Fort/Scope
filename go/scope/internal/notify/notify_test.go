// SPDX-License-Identifier: Apache-2.0

package notify

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/store"
)

func TestRoutes(t *testing.T) {
	five := int64(5)
	for _, x := range []struct {
		service, route, channel, uuid string
		id                            *int64
		want                          string
	}{
		{"sharkfin", "", "ops", "4f0c", &five, "/chat?channel=4f0c&message_id=5"},
		{"sharkfin", "", "ops", "", &five, "/chat?channel=ops&message_id=5"},
		{"sharkfin", "", "", "", &five, ""},
		{"sharkfin", "/chat?channel=4f0c&message_id=7", "renamed", "", &five, "/chat?channel=4f0c&message_id=7"},
		{"sharkfin", "/chat?channel=ops&messageId=7", "", "", &five, "/chat?channel=ops&message_id=7"},
		{"sharkfin", "/c/ops/12", "", "", &five, "/chat?seq=12&channel=ops"},
		{"Chat", "/channels/ops", "x", "", &five, "/chat?channel=ops&message_id=5"},
		{"sharkfin", "/settings", "ops", "", &five, "/settings"},
		// The vectors of scope-core's tests.
		{"sharkfin", "  ", "dm alice", "", nil, "/chat?channel=dm+alice"},
		{"sharkfin", "/?channel=ops&message_id=5", "", "", &five, "/chat?channel=ops&message_id=5"},
		{"sharkfin", "/", "ops", "", &five, "/chat?channel=ops&message_id=5"},
		{"sharkfin", "chat/my%20room", "ignored", "", &five, "/chat?channel=my+room&message_id=5"},
		{"sharkfin", "/chat?messageId=8", "ops", "", &five, "/chat?message_id=8&channel=ops"},
		{"sharkfin", "/chat?seq=3", "3f1c", "", &five, "/chat?seq=3&channel=3f1c"},
		{"sharkfin", "/?channel=3f1c&seq=7", "", "", &five, "/chat?channel=3f1c&seq=7"},
		{"sharkfin", "chat/c/ops/42/", "ignored", "", &five, "/chat?seq=42&channel=ops"},
		{"sharkfin", "/chat/c/my%20room", "", "", &five, "/chat?channel=my+room&message_id=5"},
		{"sharkfin", "/chat/c", "", "", &five, "/chat?channel=c&message_id=5"},
		{"sharkfin", "/nexus#/jobs", "", "", nil, "/nexus#/jobs"},
		{"sharkfin", "/", "", "", nil, "/"},
		{"sharkfin", "/chat", "", "", nil, "/chat"},
		{"nexus", " /channels/ops ", "x", "", &five, "/channels/ops"},
		{"nexus", "", "x", "", &five, ""},
	} {
		got := resolveRoute(x.service, &x.route, source{x.channel, x.uuid, x.id})
		if v := ""; got != nil {
			v = *got
			if v != x.want {
				t.Errorf("%+v: %q", x, v)
			}
		} else if x.want != "" {
			t.Errorf("%+v: none", x)
		}
	}
}

// TestCursor: a critical notification that overtook delayed ones moves the
// cursor only once those must have arrived.
func TestCursor(t *testing.T) {
	now := time.Now()
	c := newCursor(3, 10*time.Second)
	c.received(9, true, now)
	c.pingSent(now)
	c.pongReceived()
	if c.last != 3 {
		t.Fatalf("moved to %d too early", c.last)
	}
	c.received(5, false, now)
	if c.last != 5 {
		t.Fatalf("at %d after a normal one", c.last)
	}
	now = now.Add(10*time.Second + holdSlack)
	c.pongReceived() // answers no ping
	if c.last != 5 {
		t.Fatal("an unasked pong moved it")
	}
	c.pingSent(now)
	c.pongReceived()
	if c.last != 9 || len(c.held) != 0 {
		t.Errorf("at %d with %d held", c.last, len(c.held))
	}
	c = newCursor(0, 0)
	c.received(4, true, now)
	c.received(2, false, now)
	if c.last != 4 {
		t.Errorf("without a delay: %d", c.last)
	}
}

func TestFrames(t *testing.T) {
	ctx := context.Background()
	db, err := store.Open(ctx, ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	s := &Subscriber{Store: db}
	apply := func(f string) *domain.NotificationEvent { return s.ApplyFrame(ctx, "sharkfin", []byte(f)) }

	e := apply(`{"title":"A","channel":"general","channel_uuid":"u","id":"7","urgency":"later-tier","unknown":{"x":1}}`)
	if e == nil || e.Notification == nil || e.Notification.Urgency != domain.Active || *e.Notification.Route != "/chat?channel=u&message_id=7" {
		t.Fatalf("a notification: %+v", e)
	}
	if apply(`{"title":"A","channel":"general","channel_uuid":"u","id":"7"}`) != nil {
		t.Error("a replay shows twice")
	}
	for _, f := range []string{"", "[]", "null", `{"type":"ping"}`, `{"type":"hello"}`, `{"type":"badge"}`, `{"type":"badge","count":-1}`, `{"type":"dismiss","up_to_id":"9"}`, `{"title":5}`} {
		if e := apply(f); e != nil {
			t.Errorf("%s: %+v", f, e)
		}
	}
	if e := apply(`{"type":"badge","count":2}`); e == nil || e.Badge == nil || e.Badge.Count != 2 {
		t.Errorf("a badge: %+v", e)
	}
	if e := apply(`{"type":"dismiss","channel_uuid":"u","channel":"renamed","up_to_id":"7"}`); e == nil || e.Read == nil || len(e.Read.ReadIDs) != 1 {
		t.Errorf("a dismissal: %+v", e)
	}
	db.SetPreference(ctx, "sharkfin", domain.Mute)
	if e := apply(`{"title":"B","id":"8"}`); e != nil {
		t.Errorf("a muted service: %+v", e)
	}
	if n, _ := db.UnreadCount(ctx); n != 1 {
		t.Errorf("%d unread: a muted one still goes to the bell", n)
	}
}

// TestSubscribe: what a service gets of us, and that its 401 is told apart.
func TestSubscribe(t *testing.T) {
	asked := make(chan *http.Request, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer good" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		asked <- r
		if c, err := (&websocket.Upgrader{}).Upgrade(w, r, nil); err == nil {
			c.Close()
		}
	}))
	defer srv.Close()
	subscribe := func(token string) (int64, error) {
		o := domain.Subscription{Token: token, Since: 7, Delay: 5 * time.Second}
		return (&Subscriber{}).Subscribe(context.Background(), "sharkfin", "ws"+strings.TrimPrefix(srv.URL, "http")+"/n?a=1", o, func(domain.NotificationEvent) {})
	}
	if last, err := subscribe("good"); err != nil || last != 7 {
		t.Fatalf("%d, %v", last, err)
	}
	r := <-asked
	if got := r.Header.Get("Last-Event-ID"); got != "7" {
		t.Errorf("Last-Event-ID: %q", got)
	}
	for k, want := range map[string]string{"a": "1", "since": "7", "ping_interval": "60s", "pong_timeout": "150s", "delay": "5s", "dismiss": "true"} {
		if got := r.URL.Query().Get(k); got != want {
			t.Errorf("%s: %q, want %q", k, got, want)
		}
	}
	if _, err := subscribe("bad"); !errors.Is(err, domain.ErrTokenRefused) {
		t.Errorf("a refused token: %v", err)
	}
}
