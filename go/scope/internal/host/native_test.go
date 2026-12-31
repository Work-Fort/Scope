// SPDX-License-Identifier: Apache-2.0

package host

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
)

// phone is an app whose native code reads the streams and answers commands.
func phone(t *testing.T) (*app, chan struct{}) {
	changed := make(chan struct{}, 16)
	return launchWith(t, filepath.Join(t.TempDir(), "scope.db"), func(o *Options) {
		o.OwnStreams = true
		o.AuthChanged = func() { changed <- struct{}{} }
		o.Commands = []string{"android_state", "android_sudo_open"}
		o.Native = func(_ context.Context, command string, args json.RawMessage) (any, error) {
			if command == "android_sudo_open" {
				return nil, errors.New("not now")
			}
			return json.RawMessage(fmt.Sprintf(`{"args":%s}`, args)), nil
		}
	}), changed
}

func TestNativeCommands(t *testing.T) {
	a, _ := phone(t)
	if got := a.call(200, "android_state", map[string]string{"x": "1"}); fmt.Sprint(got) != "map[args:map[x:1]]" {
		t.Errorf("answer: %v", got)
	}
	if got := a.call(422, "android_sudo_open", nil); got["error"] != "not now" {
		t.Errorf("refusal: %v", got)
	}
	// Neither what native code didn't name, nor what it asks of Go itself.
	for _, c := range []string{"android_sudo_answer", "sudo_approval_answer", "notification_auth", "notification_accounts", "renew_session", "bootstrap", "download_link"} {
		a.call(403, c, nil)
	}
	if !strings.Contains(strings.Join(a.boot.Capabilities, " "), "android_state") {
		t.Errorf("capabilities: %v", a.boot.Capabilities)
	}
}

func TestNotificationAuth(t *testing.T) {
	ctx, f := context.Background(), testfort.New(t)
	a, changed := phone(t)
	if auth, err := a.NotificationAuth(ctx, "", ""); auth != nil || err != nil {
		t.Fatalf("signed out: %v %v", auth, err)
	}
	a.signIn(f, "default")
	select {
	case <-changed:
	case <-time.After(10 * time.Second):
		t.Fatal("native code didn't hear of the sign-in")
	}
	first, err := a.NotificationAuth(ctx, "", "")
	if err != nil || first == nil {
		t.Fatalf("signed in: %v %v", first, err)
	}
	if first.Server != f.URL+"/sf" || !strings.HasPrefix(first.Session, "sf-session") || first.Token == "" || first.Fort != "default" {
		t.Error("incomplete sign-in")
	}
	// Known, and none with a stream but Sharkfin, which has its own session.
	if !slices.Contains(first.Listed, "sharkfin") {
		t.Errorf("listed: %v", first.Listed)
	}
	if first.Services == nil || len(first.Services) != 0 {
		t.Errorf("services: %v", first.Services)
	}
	if s := fmt.Sprintf("%v %+v %#v", first, *first, *first); strings.Contains(s, first.Session) || strings.Contains(s, first.Token) {
		t.Error("printing it shows a token")
	}
	if again, _ := a.NotificationAuth(ctx, "", "another-token"); again.Token != first.Token {
		t.Error("replaced a token that nobody refused")
	}
	if fresh, _ := a.NotificationAuth(ctx, "", first.Token); fresh.Token == first.Token || fresh.Session != first.Session {
		t.Error("kept the refused token")
	}
	a.call(200, "oidc_logout", map[string]string{"fort": "default"})
	if auth, err := a.NotificationAuth(ctx, "", ""); auth != nil || err != nil {
		t.Errorf("after the sign-out: %v %v", auth, err)
	}
}

// TestNotificationAccounts: each fort has its own session, and renewing or ending
// one leaves the other alone.
func TestNotificationAccounts(t *testing.T) {
	ctx, one, two := context.Background(), testfort.New(t), testfort.New(t)
	a, _ := phone(t)
	if all, err := a.NotificationAccounts(ctx); err != nil || len(all) != 0 {
		t.Fatalf("signed out: %v %v", all, err)
	}
	a.signIn(one, "default")
	a.signIn(two, "two")
	all, err := a.NotificationAccounts(ctx)
	if err != nil || len(all) != 2 {
		t.Fatalf("two forts: %v %v", all, err)
	}
	first, second := all[0], all[1]
	if first.Fort != "default" || !first.Main || first.Server != one.URL+"/sf" || first.Account != "u" ||
		second.Fort != "two" || second.Main || second.Server != two.URL+"/sf" || second.Session == "" {
		t.Error("wrong accounts")
	}
	// What Android asks before it saves a file over plain http.
	if !first.PlainHTTP || !second.PlainHTTP {
		t.Error("the forts are on plain http")
	}
	moved, err := a.db.OIDCSession(ctx, "two")
	if err != nil {
		t.Fatal(err)
	}
	secure := *moved
	secure.PylonURL = "https://fort.example"
	if err := a.db.UpsertOIDCSession(ctx, secure); err != nil {
		t.Fatal(err)
	}
	if now, err := a.NotificationAccounts(ctx); err != nil || len(now) != 2 || !now[0].PlainHTTP || now[1].PlainHTTP {
		t.Errorf("a fort on https whose service is on plain http: %v", err)
	}
	if err := a.db.UpsertOIDCSession(ctx, *moved); err != nil {
		t.Fatal(err)
	}
	if s := fmt.Sprintf("%v %+v %#v", all, second, second); strings.Contains(s, second.Session) {
		t.Error("printing it shows a token")
	}

	// A push from a fort that isn't open: its services take its own token only.
	main, err := a.NotificationAuth(ctx, "", "")
	if err != nil || main == nil || main.Fort != "default" {
		t.Fatalf("the main fort: %v %v", main, err)
	}
	other, err := a.NotificationAuth(ctx, "two", "")
	if err != nil || other == nil || other.Fort != "two" || other.Server != second.Server || other.Session != second.Session || other.Token == "" || other.Token == main.Token {
		t.Fatalf("the other fort: %v %v", other, err)
	}
	if fresh, _ := a.NotificationAuth(ctx, "two", other.Token); fresh.Token == other.Token {
		t.Error("kept the refused token")
	}
	if same, _ := a.NotificationAuth(ctx, "default", ""); same.Token != main.Token {
		t.Error("the main fort's token changed with the other one's")
	}
	if none, err := a.NotificationAuth(ctx, "nowhere", ""); none != nil || err != nil {
		t.Errorf("a fort without a sign-in: %v %v", none, err)
	}

	if again, err := a.RenewSession(ctx, "two", "an-older-one"); err != nil || again != second.Session {
		t.Errorf("replaced a session that nobody refused: %v", err)
	}
	fresh, err := a.RenewSession(ctx, "two", second.Session)
	if err != nil || fresh == "" || fresh == second.Session {
		t.Fatalf("not renewed: %v", err)
	}
	all, _ = a.NotificationAccounts(ctx)
	if all[0].Session != first.Session || all[1].Session != fresh {
		t.Error("the renewed session isn't the stored one, or the other fort's changed")
	}

	a.call(200, "oidc_logout", map[string]string{"fort": "two"})
	if all, _ = a.NotificationAccounts(ctx); len(all) != 1 || all[0].Session != first.Session {
		t.Errorf("after signing out of one: %d", len(all))
	}
	if _, err := a.RenewSession(ctx, "two", fresh); err == nil {
		t.Error("renewed a session after the sign-out")
	}
}

// TestOwnStreams: Go opens no stream, and what native code reads reaches the bell.
func TestOwnStreams(t *testing.T) {
	ctx, f := context.Background(), testfort.New(t)
	a, _ := phone(t)
	a.signIn(f, "default")
	a.want(200, "/api/services") // the services are known

	dial, host := a.addr()
	h := a.header()
	h.Del(loopback.TokenHeader)
	h.Set("Host", host)
	d := websocket.Dialer{Subprotocols: []string{loopback.Protocol, loopback.TokenProtocol + a.boot.Token}, HandshakeTimeout: 10 * time.Second}
	shell, _, err := d.Dial("ws://"+dial+"/ws/shell", h)
	if err != nil {
		t.Fatal(err)
	}
	defer shell.Close()
	shell.SetReadDeadline(time.Now().Add(15 * time.Second))
	hear := func(kind, part string) {
		t.Helper()
		for {
			_, b, err := shell.ReadMessage()
			if err != nil {
				t.Fatalf("waiting for %s: %v", kind, err)
			}
			if strings.Contains(string(b), `"type":"`+kind+`"`) {
				if !strings.Contains(string(b), part) {
					t.Errorf("%s: %s", kind, b)
				}
				return
			}
		}
	}
	frame := []byte(`{"id":"800","channel":"ops","title":"Türe 🚪","urgency":"critical","sent_at":"2026-12-28T05:00:00Z"}`)
	a.ApplyFrame(ctx, "", "sharkfin", frame)
	hear("notification", "Türe 🚪")
	a.ApplyFrame(ctx, "", "sharkfin", frame) // a replay
	a.ApplyFrame(ctx, "", "sharkfin", []byte(`not json`))
	if s := a.want(200, "/api/notifications"); !strings.Contains(s, `"unread":1`) {
		t.Errorf("the bell: %s", s)
	}
	if err := a.MarkSourceRead(ctx, "", "sharkfin", 800); err != nil {
		t.Error(err)
	}
	hear("notifications_read", "read_ids")
	if s := a.want(200, "/api/notifications"); !strings.Contains(s, `"unread":0`) {
		t.Errorf("after reading: %s", s)
	}
	if f.Notify(`{"type":"ping"}`) != 0 {
		t.Error("Go opened a notification stream of its own")
	}
}

func TestDownloadLink(t *testing.T) {
	ctx, f := context.Background(), testfort.New(t)
	a, _ := phone(t)
	a.signIn(f, "default")
	f.Take()
	got, err := a.DownloadLink(ctx, "/forts/default/api/sharkfin/api/v1/moved")
	if err != nil || got != "https://storage.example/f?sig=1" {
		t.Errorf("a redirect to the storage: %q %v", got, err)
	}
	// The test fort is on plain HTTP, and so are its files.
	got, err = a.DownloadLink(ctx, "/forts/default/api/sharkfin/media/a/b?exp=1&sig=abc")
	if err != nil || got != f.URL+"/sf/media/a/b?exp=1&sig=abc" {
		t.Errorf("a signed file of a fort on plain HTTP: %q %v", got, err)
	}
	if !a.PlainHTTPFile(ctx, "/forts/default/api/sharkfin/media/a/b?exp=1&sig=abc") || a.PlainHTTPFile(ctx, "/forts/other/api/sharkfin/f") {
		t.Error("plain HTTP is for the files of a fort on plain HTTP")
	}
	for _, path := range []string{
		"/forts/default/api/sharkfin/api/v1/messages", // no redirect: Go doesn't pass files on
		"/forts/default/api/auth/x", "/forts/default/api/unknown/x", "/forts/default/api/sharkfin/../x",
		"/forts/default/ws/sharkfin/x", "/api/session", "https://elsewhere.example/forts/default/api/sharkfin/x", "", "%",
	} {
		if got, err := a.DownloadLink(ctx, path); err == nil {
			t.Errorf("%q gave %q", path, got)
		}
	}
	for _, r := range f.Take() {
		if strings.Contains(r.Path, "/media/") {
			t.Errorf("a signed file was fetched: %s", r.Path)
		}
	}
	if status, _, _ := a.send("GET", "/forts/default/api/sharkfin/api/v1/moved", "", http.Header{}); status != 401 {
		t.Errorf("without the cookie: %d", status)
	}
}

func TestCallAndDial(t *testing.T) {
	ctx, f := context.Background(), testfort.New(t)
	a, _ := phone(t)
	if _, _, err := a.Call(ctx, "sharkfin", "GET", "/api/v1/messages", nil); err == nil {
		t.Error("answered without a sign-in")
	}
	a.signIn(f, "default")
	f.Take()
	status, _, err := a.Call(ctx, "sharkfin", "POST", "/api/v1/messages?x=1", []byte(`{"a":1}`))
	if err != nil || status/100 != 2 {
		t.Fatalf("call: %d %v", status, err)
	}
	var paths []string
	for _, r := range f.Take() {
		paths = append(paths, r.Path)
	}
	if !strings.Contains(strings.Join(paths, " "), "/sf/api/v1/messages") {
		t.Errorf("the service saw %q", paths)
	}
	for _, x := range [][2]string{
		{"unknown", "/x"}, {"auth", "/x"}, {"sharkfin", "https://elsewhere.example/x"}, {"sharkfin", "//elsewhere.example/x"},
		{"sharkfin", "/a/../b"}, {"sharkfin", "/%2e%2e/b"}, {"sharkfin", "x"}, {"sharkfin", ""},
	} {
		if status, _, err := a.Call(ctx, x[0], "GET", x[1], nil); err == nil {
			t.Errorf("%q gave %d", x, status)
		}
		if c, err := a.Dial(ctx, x[0], x[1]); err == nil {
			c.Close()
			t.Errorf("%q connected", x)
		}
	}
	c, err := a.Dial(ctx, "sharkfin", "/api/v1/ws")
	if err != nil {
		t.Fatal(err)
	}
	c.Close()
	var refused *websocket.CloseError
	if _, err := a.Dial(ctx, "sharkfin", "/ui/health"); !errors.As(err, &refused) || strings.Contains(err.Error(), f.URL) {
		t.Errorf("no WebSocket there: %v", err)
	}
}
