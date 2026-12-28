// SPDX-License-Identifier: Apache-2.0

package store

import (
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

var ctx = context.Background()

func ptr[T any](v T) *T { return &v }

func must[T any](v T, err error) T {
	if err != nil {
		panic(err)
	}
	return v
}

// TestMigrationsAreTheRustOnes: both implementations open the same databases.
func TestMigrationsAreTheRustOnes(t *testing.T) {
	const rust = "../../../../crates/scope-core/migrations"
	if _, err := os.Stat(rust); err != nil {
		t.Skip("not in the Scope repository")
	}
	files := func(f fs.FS) map[string]string {
		out := map[string]string{}
		fs.WalkDir(f, ".", func(p string, d fs.DirEntry, err error) error {
			if err == nil && !d.IsDir() {
				out[p] = string(must(fs.ReadFile(f, p)))
			}
			return err
		})
		return out
	}
	ours, theirs := files(must(fs.Sub(migrations, "migrations"))), files(os.DirFS(rust))
	if len(ours) == 0 || !reflect.DeepEqual(ours, theirs) {
		t.Errorf("%d files here, %d in %s, or their text differs: copy them again", len(ours), len(theirs), rust)
	}
}

func TestSQLite(t *testing.T) {
	path := filepath.Join(t.TempDir(), "new", "scope.db")
	contract(t, path)
	if m := must(os.Stat(path)).Mode().Perm(); m != 0o600 {
		t.Errorf("the database with the tokens has mode %o", m)
	}
}

func TestMemory(t *testing.T) { contract(t, ":memory:") }

// TestPostgres runs a server of its own when the programs are installed, or uses
// SCOPE_TEST_POSTGRES, an empty database.
func TestPostgres(t *testing.T) {
	address := os.Getenv("SCOPE_TEST_POSTGRES")
	if address == "" {
		initdb, err := exec.LookPath("initdb")
		if err != nil || os.Getuid() == 0 {
			t.Skip("needs initdb, not as root, or SCOPE_TEST_POSTGRES")
		}
		dir := must(os.MkdirTemp("", "pg")) // short: it holds a socket
		t.Cleanup(func() { os.RemoveAll(dir) })
		if out, err := exec.Command(initdb, "-D", dir+"/d", "-U", "scope", "-A", "trust", "--no-sync").CombinedOutput(); err != nil {
			t.Fatalf("initdb: %v\n%s", err, out)
		}
		pg := exec.Command("postgres", "-D", dir+"/d", "-k", dir, "-c", "listen_addresses=", "-F")
		if err := pg.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { pg.Process.Signal(os.Interrupt); pg.Wait() })
		address = "postgres:///postgres?user=scope&host=" + dir
		for end := time.Now().Add(20 * time.Second); ; time.Sleep(50 * time.Millisecond) {
			db, err := Open(ctx, address)
			if err == nil {
				db.Close()
				break
			}
			if time.Now().After(end) {
				t.Fatal(err)
			}
		}
	}
	contract(t, address)
}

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

	fort := domain.Fort{Name: "a", Local: true, Pylon: ptr("https://p"), Services: []domain.ServiceConfig{{URL: "http://s1"}, {URL: "http://s2"}}}
	ok(db.UpsertFort(ctx, fort))
	fort.Services = fort.Services[:1]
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
		ExpiresAt: "2099-01-01T00:00:00Z", IdentityJSON: "{}", LastNotificationID: 5, PylonURL: "https://p", OIDCToken: "o", OIDCRefreshToken: "f"}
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
	ok(db.DeleteOIDCSession(ctx, "a"))
	check("sign-in after its deletion", must(db.OIDCSession(ctx, "a")) == nil, true)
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
	if _, err := db.InsertNotification(ctx, domain.Notification{Service: "x", Title: "t", Urgency: domain.Critical, CreatedAt: domain.Time{Time: time.Now()}}); err != nil {
		t.Errorf("a critical one in an old database: %v", err)
	}
}
