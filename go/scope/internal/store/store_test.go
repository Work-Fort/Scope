// SPDX-License-Identifier: Apache-2.0

package store

import (
	"context"
	"database/sql"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/store/storetest"
)

var ctx = context.Background()

func ptr[T any](v T) *T { return &v }

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

func TestSQLite(t *testing.T) {
	path := filepath.Join(t.TempDir(), "new", "scope.db")
	contract(t, path)
	if m := must(os.Stat(path)).Mode().Perm(); m != 0o600 {
		t.Errorf("the database with the tokens has mode %o", m)
	}
}

func TestMemory(t *testing.T) { contract(t, ":memory:") }

func TestPostgres(t *testing.T) { contract(t, storetest.Postgres(t)) }

func contract(t *testing.T, address string) {
	db, err := Open(ctx, address)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { db.Close() }()
	check := func(what string, got, want any) {
		t.Helper()
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: got %+v, want %+v", what, got, want)
		}
	}
	ok := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}

	check("no shell preferences", must(db.ShellPreferences(ctx)), map[string]string{})
	ok(db.UpdateShellPreferences(ctx, map[string]*string{"wf-theme": ptr("dark"), "wf-clock": ptr("h12"), "gone": nil}))
	ok(db.ForOwner(domain.Owner{Fort: "f"}).UpdateShellPreferences(ctx, map[string]*string{"wf-theme": ptr("light"), "wf-clock": nil}))
	check("shell preferences of the app's user", must(db.ShellPreferences(ctx)), map[string]string{"wf-theme": "light"})
	u, v, elsewhere := db.ForOwner(domain.Owner{UserID: "u", Fort: "f"}), db.ForOwner(domain.Owner{UserID: "v", Fort: "f"}), db.ForOwner(domain.Owner{UserID: "u", Fort: "g"})
	ok(u.UpdateShellPreferences(ctx, map[string]*string{"wf-theme": ptr("dark"), "wf-clock": ptr("h12"), "gone": nil}))
	ok(u.UpdateShellPreferences(ctx, map[string]*string{"wf-theme": ptr("light"), "wf-clock": nil, "a": ptr("")}))
	ok(v.UpdateShellPreferences(ctx, map[string]*string{"wf-theme": ptr("dark"), "a": nil}))
	check("u's shell preferences", must(u.ShellPreferences(ctx)), map[string]string{"wf-theme": "light", "a": ""})
	check("v's shell preferences", must(v.ShellPreferences(ctx)), map[string]string{"wf-theme": "dark"})
	check("u's in another fort", must(elsewhere.ShellPreferences(ctx)), map[string]string{})
	check("the app's user's after theirs", must(db.ShellPreferences(ctx)), map[string]string{"wf-theme": "light"})

	client := must(db.ClientID(ctx))
	if raw, err := base64.RawURLEncoding.DecodeString(client); err != nil || len(raw) != 16 {
		t.Errorf("client ID %q", client)
	}
	check("the client ID stays", must(db.ClientID(ctx)), client)
	db.Close()
	db = must(Open(ctx, address))
	if address != ":memory:" {
		check("the client ID after a restart", must(db.ClientID(ctx)), client)
	}

	fort := domain.Fort{Name: "a", Local: true, Pylon: ptr("https://p"), Services: []domain.ServiceConfig{{URL: "http://s1"}, {URL: "http://s2"}}}
	ok(db.UpsertFort(ctx, fort))
	fort.Services, fort.Embedded = fort.Services[:1], true
	ok(db.UpsertFort(ctx, fort))
	ok(db.UpsertFort(ctx, domain.Fort{Name: "b", Services: []domain.ServiceConfig{}}))
	check("fort", must(db.GetFort(ctx, "a")), fort)
	check("active before", must(db.ActiveFort(ctx)), "")
	ok(db.SetActiveFort(ctx, "a"))
	ok(db.SetActiveFort(ctx, "b"))
	check("active", must(db.ActiveFort(ctx)), "b")
	ok(db.DeleteFort(ctx, "b"))
	check("forts", len(must(db.ListForts(ctx))), 1)
	if _, err := db.GetFort(ctx, "b"); !errors.Is(err, domain.ErrNotFound) {
		t.Errorf("a deleted fort: %v", err)
	}

	at := domain.Time{Time: time.Date(2026, 1, 2, 3, 4, 5, 123000000, time.UTC)}
	n := func(id int64, u domain.Urgency, channel, uuid *string) domain.Notification {
		return domain.Notification{Service: "sharkfin", Title: "t", Body: ptr("b"), Urgency: u, Route: ptr("/chat"), CreatedAt: at, SourceID: &id, SourceChannel: channel, SourceChannelUUID: uuid}
	}
	for i, x := range []domain.Notification{
		n(10, domain.Active, ptr("general"), nil), n(11, domain.Critical, ptr("general"), ptr("u-1")),
		n(12, domain.Passive, ptr("general"), ptr("u-1")), n(13, domain.Active, ptr("other"), ptr("u-2")),
	} {
		id, isNew, err := db.InsertNotificationIfNew(ctx, x)
		ok(err)
		check("insert", []any{id, isNew}, []any{int64(i + 1), true})
	}
	_, isNew, err := db.InsertNotificationIfNew(ctx, n(12, domain.Passive, ptr("general"), ptr("u-1")))
	ok(err)
	check("a replay is new", isNew, false)
	list := must(db.ListNotifications(ctx, 2, ptr(int64(4))))
	check("page", []int64{*list[0].ID, *list[1].ID}, []int64{3, 2})
	check("time", list[0].CreatedAt.Equal(at.Time), true)
	check("unread", must(db.UnreadCount(ctx)), int64(4))
	ok(db.MarkRead(ctx, 1))
	check("dismissed", must(db.MarkReadBySource(ctx, "sharkfin", domain.SourceChannel{Name: "general", UUID: "u-1"}, 12)), []int64{2, 3})
	check("dismissed at another service", len(must(db.MarkReadBySource(ctx, "flow", domain.SourceChannel{Name: "other"}, 99))), 0)
	ok(db.MarkRead(ctx, 99))
	check("unread at the end", must(db.UnreadCount(ctx)), int64(0))
	id := must(db.InsertNotification(ctx, n(20, domain.Critical, nil, nil)))
	ok(db.MarkRead(ctx, 99))
	check("critical stays", len(must(db.ListUnreadCritical(ctx, 5))), 1)
	check("read one", must(db.MarkOneRead(ctx, id)), true)
	check("read it again", must(db.MarkOneRead(ctx, id)), false)

	check("default level", must(db.Preference(ctx, "x")), domain.AllowUrgent)
	ok(db.SetPreference(ctx, "x", domain.Mute))
	check("level", must(db.Preference(ctx, "x")), domain.Mute)

	check("no sign-in", must(db.OIDCSession(ctx, "a")) == nil, true)
	s := domain.OIDCSession{FortName: "a", ServerURL: "https://s", IssuerURL: "https://i", ClientID: "c", RedirectURI: "r", SessionToken: "t",
		ExpiresAt: "2099-01-01T00:00:00Z", IdentityJSON: "{}", LastNotificationID: 5, PylonURL: "https://p", OIDCToken: "o", OIDCRefreshToken: "f", OwnerSub: "ann"}
	ok(db.UpsertOIDCSession(ctx, s))
	check("sign-in", *must(db.OIDCSession(ctx, "a")), s)
	ok(db.UpdateNotificationCursor(ctx, "a", "flow", 7))
	ok(db.UpdateNotificationCursor(ctx, "a", "flow", 3))
	check("cursor never goes back", must(db.NotificationCursor(ctx, "a", "flow")), int64(7))
	check("another fort's cursor", must(db.NotificationCursor(ctx, "b", "flow")), int64(0))
	check("sharkfin's cursor", must(db.NotificationCursor(ctx, "a", "sharkfin")), int64(5))

	if address != ":memory:" { // opening again keeps everything
		ok(db.Close())
		if db, err = Open(ctx, address); err != nil {
			t.Fatal(err)
		}
		check("sign-in after reopening", *must(db.OIDCSession(ctx, "a")), s)
		check("notifications after reopening", len(must(db.ListNotifications(ctx, 50, nil))), 5)
	}
	ownersShareNothing(t, db)
	appFortsContract(t, db)
	outboxContract(t, db)
	ok(db.DeleteOIDCSession(ctx, "a"))
	check("sign-in after its deletion", must(db.OIDCSession(ctx, "a")) == nil, true)
}

// ownersShareNothing: two users of a fort, one of them on another fort too, and
// the zero Owner. As scope-core's owners_share_nothing.
// appForts: the forts that the user of an app added, and what goes with them.
func appFortsContract(t *testing.T, db domain.Store) {
	t.Helper()
	check := func(what string, got, want any) {
		t.Helper()
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: got %+v, want %+v", what, got, want)
		}
	}
	ok := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	check("none", must(db.AppForts(ctx)), []domain.AppFort{})
	served := len(must(db.ListForts(ctx)))
	ok(db.SaveAppFort(ctx, domain.AppFort{Name: "team", Label: "Team", Pylon: "https://t"}))
	ok(db.ActivateAppFort(ctx, "team"))
	ok(db.ActivateAppFort(ctx, "home-x")) // one that the user didn't add
	ok(db.ActivateAppFort(ctx, "team"))
	ok(db.SaveAppFort(ctx, domain.AppFort{Name: "team", Label: "Team 2", Pylon: "https://t"}))
	check("renamed, still the active one", must(db.AppForts(ctx)), []domain.AppFort{{Name: "home-x"}, {Name: "team", Label: "Team 2", Pylon: "https://t", Active: true}})
	check("scope-server's forts", len(must(db.ListForts(ctx))), served)

	n := domain.Notification{Service: "own", Title: "t", Urgency: domain.Active, CreatedAt: domain.Time{Time: time.Date(2026, 12, 28, 0, 0, 0, 0, time.UTC)}, SourceID: ptr(int64(1))}
	team, other, web := db.ForOwner(domain.Owner{Fort: "team"}), db.ForOwner(domain.Owner{Fort: "home-x"}), db.ForOwner(domain.Owner{UserID: "u9", Fort: "team"})
	for _, s := range []domain.Store{team, other, web} {
		_, isNew, err := s.InsertNotificationIfNew(ctx, n)
		ok(err)
		check("the same message at another fort is new", isNew, true)
		ok(s.SetPreference(ctx, "own", domain.Mute))
	}
	ok(team.UpdateNotificationCursor(ctx, "team", "own", 4))
	ok(other.UpdateNotificationCursor(ctx, "home-x", "own", 5))
	ok(db.ForgetAppFort(ctx, "team"))
	check("forgotten", must(db.AppForts(ctx)), []domain.AppFort{{Name: "home-x"}})
	check("its notifications", must(team.UnreadCount(ctx)), int64(0))
	check("its cursor", must(team.NotificationCursor(ctx, "team", "own")), int64(0))
	if must(team.Preference(ctx, "own")) == domain.Mute {
		t.Error("its level is still there")
	}
	for _, s := range []domain.Store{other, web} { // another fort, and a user of the web server
		check("others' notifications", must(s.UnreadCount(ctx)), int64(1))
		check("others' level", must(s.Preference(ctx, "own")), domain.Mute)
	}
	check("others' cursor", must(other.NotificationCursor(ctx, "home-x", "own")), int64(5))
	ok(db.ForgetAppFort(ctx, "team")) // twice

	// The rows of an app that had one fort become that fort's, once.
	old := db.ForOwner(domain.Owner{})
	before := must(old.UnreadCount(ctx))
	ok(old.SetPreference(ctx, "adopted", domain.Mute))
	ok(db.AdoptRows(ctx, "first"))
	ok(db.AdoptRows(ctx, "home-x"))
	check("adopted", []int64{must(old.UnreadCount(ctx)), must(db.ForOwner(domain.Owner{Fort: "first"}).UnreadCount(ctx)), must(other.UnreadCount(ctx))}, []int64{0, before, 1})
	check("adopted level", must(db.ForOwner(domain.Owner{Fort: "first"}).Preference(ctx, "adopted")), domain.Mute)
}

func ownersShareNothing(t *testing.T, db domain.Store) {
	t.Helper()
	for _, x := range [][2]string{{"", "home"}, {" ", "home"}, {"u1", ""}} {
		if o, ok := domain.UserOwner(x[0], x[1]); ok || o != (domain.Owner{}) {
			t.Errorf("%q names an owner", x)
		}
	}
	check := func(what string, got, want any) {
		t.Helper()
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: got %+v, want %+v", what, got, want)
		}
	}
	ok := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	at := domain.Time{Time: time.Date(2026, 12, 28, 0, 0, 0, 0, time.UTC)}
	n := domain.Notification{Service: "own", Title: "t", Urgency: domain.Critical, CreatedAt: at, SourceID: ptr(int64(5)), SourceChannel: ptr("ops")}
	owners := []domain.Owner{{UserID: "u1", Fort: "home"}, {UserID: "u2", Fort: "home"}, {UserID: "u1", Fort: "away"}, {}}
	zero := must(db.UnreadCount(ctx)) // has rows of its own
	unread := func(i int) int64 {
		got := must(db.ForOwner(owners[i]).UnreadCount(ctx))
		if owners[i].Local() {
			got -= zero
		}
		return got
	}
	var ids []int64
	for i, o := range owners {
		s := db.ForOwner(o)
		id, isNew, err := s.InsertNotificationIfNew(ctx, n)
		ok(err)
		check("new to each owner", isNew, true)
		ids = append(ids, id)
		_, isNew, err = s.InsertNotificationIfNew(ctx, n)
		ok(err)
		check("new twice", isNew, false)
		plain := n
		plain.Urgency = domain.Passive
		must(s.InsertNotification(ctx, plain))
		ok(s.UpdateNotificationCursor(ctx, "home", "own", int64(10+i)))
	}
	for i, o := range owners {
		s := db.ForOwner(o)
		check("cursor", must(s.NotificationCursor(ctx, "home", "own")), map[string]int64{"u1": 12, "u2": 11, "": 13}[o.UserID])
		check("unread", unread(i), int64(2))
		check("critical", *must(s.ListUnreadCritical(ctx, 1))[0].ID, ids[i])
		if !o.Local() {
			check("list", len(must(s.ListNotifications(ctx, 10, nil))), 2)
			check("page", len(must(s.ListNotifications(ctx, 10, ptr(int64(1<<40))))), 2)
		}
	}
	// The first user reads and mutes everything they can.
	first := db.ForOwner(owners[0])
	for _, id := range ids[1:] {
		check("read another's", must(first.MarkOneRead(ctx, id)), false)
	}
	ok(first.MarkRead(ctx, 1<<40))
	check("critical stays", unread(0), int64(1))
	check("dismissed", must(first.MarkReadBySource(ctx, "own", domain.SourceChannel{Name: "ops"}, 100)), ids[:1])
	check("nothing left", len(must(first.MarkSourceRead(ctx, "own", 5))), 0)
	ok(first.SetPreference(ctx, "own", domain.PassiveOnly))
	ok(first.SetPreference(ctx, "own", domain.Mute))
	check("muted", must(first.Preference(ctx, "own")), domain.Mute)
	// A user's Sharkfin cursor needs no OIDC session, unlike the zero Owner's.
	ok(first.UpdateNotificationCursor(ctx, "home", "sharkfin", 3))
	ok(first.UpdateNotificationCursor(ctx, "home", "sharkfin", 2))
	check("sharkfin's cursor", must(first.NotificationCursor(ctx, "home", "sharkfin")), int64(3))
	for i, o := range owners[1:] {
		s := db.ForOwner(o)
		check("others' unread", unread(i+1), int64(2))
		check("others' level", must(s.Preference(ctx, "own")), domain.AllowUrgent)
		if o.UserID != "u1" {
			check("others' cursor", must(s.NotificationCursor(ctx, "home", "sharkfin")), int64(0))
		}
	}
	ok(first.DeleteOIDCSession(ctx, "none"))
	check("zero Owner's cursor", must(db.NotificationCursor(ctx, "home", "own")), int64(13))
}

// TestOldDatabase opens one from before pylon tokens, sources and the critical tier.
func TestOldDatabase(t *testing.T) {
	path := filepath.Join(t.TempDir(), "old.db")
	raw := must(sql.Open(sqliteDriver, path))
	for _, q := range []string{
		`CREATE TABLE notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, service TEXT NOT NULL, title TEXT NOT NULL, body TEXT,
			urgency TEXT NOT NULL DEFAULT 'passive' CHECK (urgency IN ('passive', 'active')), route TEXT, read INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL)`,
		`INSERT INTO notifications (service, title, urgency, created_at) VALUES ('sharkfin', 'old', 'active', '2025-01-01T00:00:00+00:00'), ('flow', 'kept', 'active', '2025-01-01T00:00:00+00:00')`,
	} {
		if _, err := raw.Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	raw.Close()
	db, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if got := must(db.UnreadCount(ctx)); got != 1 {
		t.Errorf("%d unread, want only flow's", got)
	}
	alice, _ := domain.UserOwner("alice", "home")
	if got := must(db.ForOwner(alice).ListNotifications(ctx, 9, nil)); len(got) != 0 {
		t.Errorf("a user got rows from before owners: %+v", got)
	}
	if _, err := db.InsertNotification(ctx, domain.Notification{Service: "x", Title: "t", Urgency: domain.Critical, CreatedAt: domain.Time{Time: time.Now()}}); err != nil {
		t.Errorf("a critical one in an old database: %v", err)
	}
}

// outboxContract: what the host's tests can't see, and the same SQL on Postgres.
func outboxContract(t *testing.T, db domain.Store) {
	o := domain.Outbox{Fort: "a", Owner: "ann", Service: "sharkfin"}
	item := domain.OutboxItem{ID: "m-1", Payload: []byte(`{"text":"zoë"}`), CreatedAt: domain.Time{Time: time.Date(2026, 1, 2, 3, 4, 5, 123000000, time.UTC)}}
	epoch, items, err := db.OpenOutbox(ctx, o)
	if err != nil || len(items) != 0 {
		t.Fatal(items, err)
	}
	o.Epoch = epoch
	for range 2 {
		if err := db.PutOutboxItem(ctx, o, item); err != nil {
			t.Fatal(err)
		}
	}
	if _, items, _ = db.OpenOutbox(ctx, o); len(items) != 1 || string(items[0].Payload) != string(item.Payload) || !items[0].CreatedAt.Equal(item.CreatedAt.Time) {
		t.Errorf("%+v", items)
	}
	bob := o
	bob.Owner = "bob"
	if _, items, _ = db.OpenOutbox(ctx, bob); len(items) != 0 {
		t.Errorf("bob reads %+v", items)
	}
	before := must(db.OIDCSession(ctx, "a"))
	next := *before
	next.OwnerSub = "bob"
	if n := must(db.SignIn(ctx, next, 0)); n != 1 || *must(db.OIDCSession(ctx, "a")) != *before {
		t.Errorf("held up: %d", n)
	}
	if n := must(db.SignOut(ctx, "a", 0, true)); n != 1 || *must(db.OIDCSession(ctx, "a")) != *before {
		t.Errorf("sign-out held up: %d", n)
	}
	if n := must(db.SignIn(ctx, next, 1)); n != 0 || must(db.OIDCSession(ctx, "a")).OwnerSub != "bob" || must(db.OutboxWaiting(ctx, "a")) != 0 {
		t.Errorf("not signed in: %d", n)
	}
	if err := db.PutOutboxItem(ctx, o, item); !errors.Is(err, domain.ErrOutboxStale) {
		t.Errorf("a late write: %v", err)
	}
	if n := must(db.SignOut(ctx, "a", domain.DiscardAll, false)); n != 0 {
		t.Errorf("%d", n)
	}
	if s := must(db.OIDCSession(ctx, "a")); s.OwnerSub+s.OIDCToken+s.SessionToken+s.OIDCRefreshToken+s.IdentityJSON != "" || s.PylonURL == "" {
		t.Errorf("signed out: %+v", s)
	}
}
