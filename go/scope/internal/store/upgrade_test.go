// SPDX-License-Identifier: Apache-2.0

package store

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// TestUpgradeFromTauri opens a database as the Tauri app leaves it
// (crates/scope-core/tests/go_upgrade.rs wrote it): the user is still signed in and
// keeps notifications, levels and cursors. With SCOPE_GO_DB the result is left there
// for the Rust test of the way back.
func TestUpgradeFromTauri(t *testing.T) {
	old, err := os.ReadFile("testdata/tauri.db")
	if err != nil {
		t.Fatal(err)
	}
	path := os.Getenv("SCOPE_GO_DB")
	if path == "" {
		path = filepath.Join(t.TempDir(), "scope.db")
	}
	if err := os.WriteFile(path, old, 0o600); err != nil {
		t.Fatal(err)
	}
	created := time.Date(2026, 12, 28, 1, 2, 3, 456e6, time.UTC)
	session := domain.OIDCSession{FortName: "home", ServerURL: "https://sharkfin.example.com", IssuerURL: "https://passport.example.com",
		ClientID: "workfort-app", RedirectURI: "http://127.0.0.1/callback", SessionToken: "test-session", ExpiresAt: "2027-01-02T03:04:05Z",
		IdentityJSON: `{"username":"zoë"}`, LastNotificationID: 41, PylonURL: "https://pylon.example.com", OIDCToken: "test-access", OIDCRefreshToken: "test-refresh"}
	for _, start := range []string{"first", "second"} {
		db, err := Open(ctx, path)
		if err != nil {
			t.Fatal(start, err)
		}
		if got := must(db.ActiveFort(ctx)); got != "home" {
			t.Errorf("%s: active fort %q", start, got)
		}
		if f := must(db.GetFort(ctx, "home")); f.PylonURL() != "https://pylon.example.com" || f.Local {
			t.Errorf("%s: %+v", start, f)
		}
		if got := must(db.OIDCSession(ctx, "home")); got == nil || *got != session {
			t.Errorf("%s: %+v", start, got)
		}
		if a, b := must(db.Preference(ctx, "flow")), must(db.Preference(ctx, "hive")); a != domain.Mute || b != domain.PassiveOnly {
			t.Errorf("%s: levels %q, %q", start, a, b)
		}
		if start == "first" {
			if got := must(db.NotificationCursor(ctx, "home", "flow")); got != 17 {
				t.Errorf("cursor %d", got)
			}
			list := must(db.ListNotifications(ctx, 9, nil))
			if len(list) != 2 || list[0].Title != "unread" || list[0].Read || !list[1].Read || list[0].Urgency != domain.Critical || !list[0].CreatedAt.Equal(created) {
				t.Fatalf("%+v", list)
			}
			if n := must(db.UnreadCount(ctx)); n != 1 {
				t.Errorf("%d unread", n)
			}
			// It works on.
			if ok, err := db.MarkOneRead(ctx, *list[0].ID); err != nil || !ok {
				t.Error(ok, err)
			}
			if err := db.UpdateNotificationCursor(ctx, "home", "flow", 18); err != nil {
				t.Error(err)
			}
			if _, err := db.InsertNotification(ctx, domain.Notification{Service: "flow", Title: "from Go", Urgency: domain.Critical, CreatedAt: domain.Time{Time: created}}); err != nil {
				t.Error(err)
			}
		}
		if err := db.Close(); err != nil {
			t.Error(err)
		}
	}
}
