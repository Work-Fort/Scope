// SPDX-License-Identifier: Apache-2.0

package host

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/presence"
	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
)

// seen is a client as Sentinel lists it.
type seen struct {
	ID       string    `json:"client_id"`
	User     string    `json:"user_id"`
	Platform string    `json:"client_platform"`
	Version  string    `json:"client_version"`
	Channel  string    `json:"install_channel"`
	Currency string    `json:"version_currency"`
	LastSeen time.Time `json:"last_seen_at"`
}

// clients is what the holder of token reads; whose is a user or "".
func clients(t *testing.T, f *testfort.Fort, token, whose string) (status int, found []seen) {
	t.Helper()
	r, _ := http.NewRequest("GET", f.URL+"/sentinel/v1/connected-clients?user_id="+whose, nil)
	r.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultTransport.RoundTrip(r)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	var out struct{ Clients []seen }
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatalf("%d %q", resp.StatusCode, b)
	}
	return resp.StatusCode, out.Clients
}

// report runs a's Reporter, as the desktop and Android apps do. stop is how a crash looks to
// the fort: nothing more comes.
func (a *app) report(c domain.Client) (stop func()) {
	r := presence.New(func() presence.Host { return a.Host }, func(context.Context) (domain.Client, error) { return c, nil })
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); r.Run(ctx) }()
	stop = func() { cancel(); <-done }
	a.t.Cleanup(stop)
	return stop
}

// TestScopeClientVersionVisibility: the fort and who helps its users see which version runs
// on each phone and computer, and get nothing more from it (#workfort-product#877). Sentinel
// is testfort's, after the contract in Proto.
func TestScopeClientVersionVisibility(t *testing.T) {
	for name, config := range map[string]domain.Fort{
		"embedded":  {Name: localFort, Local: true, Embedded: true, Services: []domain.ServiceConfig{}},
		"connected": {Name: "work", Services: []domain.ServiceConfig{}},
	} {
		t.Run(name, func(t *testing.T) { versionVisibility(t, config) })
	}
}

func versionVisibility(t *testing.T, config domain.Fort) {
	ctx, dir, fort := context.Background(), t.TempDir(), config.Name
	f, elsewhere := testfort.New(t), testfort.New(t)
	for _, x := range []*testfort.Fort{f, elsewhere} {
		x.Set(func() { x.Sentinel.On = true; x.Sentinel.Readers = []string{"support"} })
	}
	signedIn := func(db string, at *testfort.Fort, user string) *app {
		t.Helper()
		a := launch(t, filepath.Join(dir, db))
		if err := a.db.UpsertFort(ctx, config); err != nil {
			t.Fatal(err)
		}
		at.Set(func() { at.Claims = map[string]any{"sub": user} })
		a.signIn(at, fort)
		return a
	}
	token := func(a *app) string {
		t.Helper()
		token := a.account.Token(ctx, fort, nil)
		if token == "" {
			t.Fatal("no token")
		}
		return token
	}
	// wait reads as the holder of token until the list is as it should be.
	wait := func(token, whose string, ok func([]seen) bool) []seen {
		t.Helper()
		for end := time.Now().Add(15 * time.Second); ; time.Sleep(20 * time.Millisecond) {
			status, found := clients(t, f, token, whose)
			if status == 200 && ok(found) {
				return found
			}
			if time.Now().After(end) {
				t.Fatalf("%d %+v", status, found)
			}
		}
	}
	find := func(all []seen, platform string) seen {
		t.Helper()
		i := slices.IndexFunc(all, func(s seen) bool { return s.Platform == platform })
		if i < 0 {
			t.Fatalf("no %s in %+v", platform, all)
		}
		return all[i]
	}

	laptop, phone := signedIn("laptop.db", f, "kim"), signedIn("phone.db", f, "kim")
	support, colleague := token(signedIn("support.db", f, "support")), token(signedIn("colleague.db", f, "lee"))
	crash := laptop.report(domain.Client{Platform: "linux", Version: "v0.192.0", Channel: "aur", Currency: domain.UpdateAvailable, CheckedAt: time.Now()})
	phone.report(domain.Client{Platform: "android", Version: "0.193.2", Channel: "play-store"})

	// Two clients of one user, each with what is known of it.
	two := func(all []seen) bool { return len(all) == 2 }
	own := wait(token(laptop), "", two)
	old, unknown := find(own, "linux"), find(own, "android")
	if old.ID == unknown.ID || old.User != "kim" || unknown.User != "kim" {
		t.Errorf("not two clients of one user: %+v", own)
	}
	if old.Version != "0.192.0" || old.Channel != "aur" || old.Currency != "UPDATE_CURRENCY_UPDATE_AVAILABLE" || old.LastSeen.IsZero() {
		t.Errorf("the laptop: %+v", old)
	}
	if c := unknown.Currency; unknown.Version != "0.193.2" || c != "" && c != "UPDATE_CURRENCY_UNSPECIFIED" {
		t.Errorf("unknown must not look like up to date: %+v", unknown)
	}

	// Support sees both; a colleague and another fort's support see nothing.
	if got := wait(support, "kim", two); !slices.Equal(got, own) {
		t.Errorf("support reads %+v, want %+v", got, own)
	}
	if status, got := clients(t, f, colleague, "kim"); status != 403 || len(got) != 0 {
		t.Errorf("a colleague: %d %+v", status, got)
	}
	if status, got := clients(t, f, colleague, ""); status != 200 || len(got) != 0 {
		t.Errorf("a colleague's own: %d %+v", status, got)
	}
	foreign := token(signedIn("foreign.db", elsewhere, "support"))
	if status, got := clients(t, f, foreign, "kim"); status != 401 || len(got) != 0 {
		t.Errorf("another fort's support: %d %+v", status, got)
	}
	if status, got := clients(t, elsewhere, foreign, ""); status != 200 || len(got) != 0 {
		t.Errorf("the other fort heard of clients that aren't signed in to it: %d %+v", status, got)
	}

	// It is only a report: no other route is used, and the page can neither ask for the
	// client ID nor change it.
	f.Set(func() {
		for _, r := range f.Sentinel.Requests {
			if r != "POST /v1/connected-clients" && r != "GET /v1/connected-clients" {
				t.Errorf("an app asked for %s", r)
			}
		}
	})
	if got, _ := json.Marshal(laptop.call(200, "get_shell_preferences", nil)); strings.Contains(string(got), old.ID) {
		t.Errorf("the page reads the client ID: %s", got)
	}
	for _, c := range laptop.boot.Capabilities {
		if strings.Contains(c, "client") || strings.Contains(c, "presence") || strings.Contains(c, "sentinel") {
			t.Errorf("the page may call %s", c)
		}
	}

	// A crash sends nothing, so the last version stays with its time. After the next start it
	// is the same client.
	crash()
	laptop.Close()
	if got := find(wait(support, "kim", two), "linux"); got != old {
		t.Errorf("after a crash: %+v, want %+v", got, old)
	}
	laptop = launch(t, filepath.Join(dir, "laptop.db"))
	laptop.report(domain.Client{Platform: "linux", Version: "v0.193.2", Channel: "aur", Currency: domain.UpToDate, CheckedAt: time.Now()})
	now := find(wait(support, "kim", func(all []seen) bool {
		return two(all) && slices.ContainsFunc(all, func(s seen) bool { return s.Platform == "linux" && s.Version == "0.193.2" })
	}), "linux")
	if now.ID != old.ID || !now.LastSeen.After(old.LastSeen) || now.Currency != "UPDATE_CURRENCY_UP_TO_DATE" {
		t.Errorf("after the update: %+v, before %+v", now, old)
	}
}
