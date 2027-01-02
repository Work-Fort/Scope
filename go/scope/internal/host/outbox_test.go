// SPDX-License-Identifier: Apache-2.0

package host

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
)

// outboxPage is a service's UI in the page of an app.
type outboxPage struct {
	*app
	fort, service string
	epoch         int64
}

type answer struct {
	Status, Fort string
	Epoch        int64
	Waiting      int
	Items        []struct {
		ID      string
		Payload json.RawMessage
		Created string `json:"created_at"`
	}
}

func (a *app) ask(command string, args map[string]any) (v answer) {
	a.t.Helper()
	b, _ := json.Marshal(map[string]any{"command": command, "args": args})
	status, _, body := a.send("POST", "/_host/invoke", string(b), a.header())
	if status != 200 {
		a.t.Fatalf("%s: %d %q", command, status, body)
	}
	json.Unmarshal([]byte(body), &v)
	return v
}

func (a *app) outboxOf(fort, service string) *outboxPage {
	a.t.Helper()
	p := &outboxPage{app: a, fort: fort, service: service}
	p.epoch = a.ask("outbox_open", map[string]any{"fort": fort, "service": service}).Epoch
	return p
}

func (p *outboxPage) put(want, id, payload string) {
	p.t.Helper()
	got := p.ask("outbox_put", map[string]any{"fort": p.fort, "service": p.service, "epoch": p.epoch, "id": id, "payload": json.RawMessage(payload)})
	if got.Status != want {
		p.t.Errorf("put %s: %s, want %s", id, got.Status, want)
	}
}

func (p *outboxPage) remove(want, id string) {
	p.t.Helper()
	if got := p.ask("outbox_remove", map[string]any{"fort": p.fort, "service": p.service, "epoch": p.epoch, "id": id}); got.Status != want {
		p.t.Errorf("remove %s: %s, want %s", id, got.Status, want)
	}
}

// has checks what the page that is open now reads, whatever p's epoch.
func (p *outboxPage) has(want ...string) {
	p.t.Helper()
	got := []string{}
	for _, x := range p.ask("outbox_open", map[string]any{"fort": p.fort, "service": p.service}).Items {
		if x.Created == "" {
			p.t.Errorf("%s has no time", x.ID)
		}
		got = append(got, x.ID+string(x.Payload))
	}
	if !slices.Equal(got, want) {
		p.t.Errorf("%s in %s: %v, want %v", p.service, p.fort, got, want)
	}
}

func (a *app) waiting(fort string, want int) {
	a.t.Helper()
	if got := a.ask("outbox_waiting", map[string]any{"fort": fort}).Waiting; got != want {
		a.t.Errorf("%d waiting in %s, want %d", got, fort, want)
	}
}

// signInAs returns the app's answer to the callback.
func (a *app) signInAs(f *testfort.Fort, fort, sub string) answer {
	a.t.Helper()
	f.Set(func() { f.Claims = map[string]any{"sub": sub} })
	got := a.call(200, "start_fort_login", map[string]string{"fort": fort, "fortUrl": f.URL, "redirectUri": system})
	return a.ask("complete_oidc_callback", map[string]any{"fort": fort, "callbackUrl": a.browser(got["auth_url"].(string))})
}

// eachApp runs test as the desktop app, and as Android's, whose native code reads the streams.
func eachApp(t *testing.T, test func(t *testing.T, launch func(db string) *app)) {
	for name, own := range map[string]bool{"desktop": false, "android": true} {
		t.Run(name, func(t *testing.T) {
			test(t, func(db string) *app { return launchWith(t, db, func(o *Options) { o.OwnStreams = own }) })
		})
	}
}

func TestHostOfflineOutbox(t *testing.T) {
	eachApp(t, func(t *testing.T, launch func(string) *app) {
		db, f := filepath.Join(t.TempDir(), "scope.db"), testfort.New(t)
		a := launch(db)
		for _, c := range outboxCommands {
			if !slices.Contains(a.boot.Capabilities, c) {
				t.Errorf("%s isn't offered", c)
			}
		}
		if got := a.ask("outbox_open", map[string]any{"service": "sharkfin"}).Status; got != "signed_out" {
			t.Errorf("before a sign-in: %s", got)
		}
		a.signInAs(f, "default", "ann")
		p := a.outboxOf("default", "sharkfin")
		p.put("ok", "m-1", `{ "text": "one" }`)
		p.put("ok", "m-2", `{"text":"two"}`)
		p.put("ok", "m-1", `{"text":"one"}`) // the answer got lost
		p.put("conflict", "m-1", `{"text":"other"}`)
		a.outboxOf("default", "flow").put("ok", "m-1", `1`)
		a.waiting("default", 3)

		// A restart keeps the items, their IDs and the page's right to write.
		a.Close()
		a = launch(db)
		p.app = a
		p.has(`m-1{"text":"one"}`, `m-2{"text":"two"}`)
		p.remove("ok", "m-1")
		p.remove("ok", "m-1")
		p.has(`m-2{"text":"two"}`)

		// So does the end of the session, and the same user's next one.
		f.Revoke()
		if a.authenticated("default") {
			t.Fatal("the session didn't end")
		}
		p.has(`m-2{"text":"two"}`)
		p.put("ok", "m-3", `3`)
		if got := a.signInAs(f, "default", "ann"); got.Status != "" {
			t.Errorf("the same user again: %+v", got)
		}
		p.put("ok", "m-4", `4`)
		p.has(`m-2{"text":"two"}`, "m-33", "m-44")
		a.waiting("default", 4)

		// Signing out asks first, and for the right number.
		for _, discard := range []int{0, 3, -1} {
			if got := a.ask("oidc_logout", map[string]any{"fort": "default", "discard": discard}); got.Waiting != 4 {
				t.Errorf("discard %d: %+v", discard, got)
			}
		}
		if !a.authenticated("default") {
			t.Fatal("signed out without a yes")
		}
		p.has(`m-2{"text":"two"}`, "m-33", "m-44")
		if got := a.ask("oidc_logout", map[string]any{"fort": "default", "discard": 4}); got.Waiting != 0 {
			t.Errorf("signing out: %+v", got)
		}
		a.waiting("default", 0)
		p.put("signed_out", "m-5", `5`)
		a.signInAs(f, "default", "ann")
		p.put("stale", "m-2", `{"text":"two"}`)
		p.remove("stale", "m-2")
		p.has()

		for _, args := range []map[string]any{
			{"service": "Sharkfin", "id": "x", "payload": 1}, {"service": "", "id": "x", "payload": 1}, {"service": "a_b", "id": "x", "payload": 1},
			{"service": "flow", "id": "", "payload": 1}, {"service": "flow", "id": "a b", "payload": 1}, {"service": "flow", "id": strings.Repeat("x", 129), "payload": 1},
			{"service": "flow", "id": "x"},
		} {
			b, _ := json.Marshal(map[string]any{"command": "outbox_put", "args": args})
			if status, _, body := a.send("POST", "/_host/invoke", string(b), a.header()); status != 422 {
				t.Errorf("%v: %d %s", args, status, body)
			}
		}
	})
}

func TestOfflineOutboxIsolation(t *testing.T) {
	eachApp(t, func(t *testing.T, launch func(string) *app) {
		one, two := testfort.New(t), testfort.New(t)
		a := launch(filepath.Join(t.TempDir(), "scope.db"))
		a.signInAs(one, "default", "ann")
		p := a.outboxOf("default", "sharkfin")
		p.put("ok", "m-1", `"ann's"`)
		// What the page says about the user doesn't count.
		got := a.ask("outbox_open", map[string]any{"service": "sharkfin", "user_id": "bob", "owner": "bob", "owner_sub": "bob"})
		if len(got.Items) != 1 {
			t.Errorf("another name hid the items: %+v", got)
		}

		// Another fort has its own, and a page can't reach the one that isn't shown.
		team := a.add("Team", two.URL)
		a.open(team)
		a.signInAs(two, team, "ann")
		q := a.outboxOf(team, "sharkfin")
		q.has()
		q.put("ok", "m-1", `"team's"`)
		a.call(422, "outbox_open", map[string]string{"fort": "default", "service": "sharkfin"})
		a.open("default")
		p.has(`m-1"ann's"`)

		// Another account, whose sign-in waits for the user's word.
		for range 2 {
			if got := a.signInAs(one, "default", "bob"); got.Status != "other_account" || got.Waiting != 1 {
				t.Fatalf("another account: %+v", got)
			}
			p.has(`m-1"ann's"`)
			a.ask("cancel_sign_in", map[string]any{"fort": "default"})
			a.call(422, "finish_sign_in", map[string]string{"fort": "default"})
		}
		if owner, _, _ := a.account.Owner(context.Background(), "default"); !strings.HasSuffix(owner, " ann") {
			t.Errorf("after Cancel the outbox is %q's", owner)
		}
		p.put("ok", "m-2", `2`) // the earlier sign-in still works

		// More than the user was told of: it asks again.
		a.signInAs(one, "default", "bob")
		p.put("ok", "m-3", `3`)
		if got := a.ask("finish_sign_in", map[string]any{"fort": "default", "discard": 2}); got.Status != "other_account" || got.Waiting != 3 {
			t.Errorf("one more came: %+v", got)
		}
		if got := a.ask("finish_sign_in", map[string]any{"fort": "default", "discard": 3}); got.Status != "" || !a.authenticated("default") {
			t.Errorf("Continue: %+v", got)
		}
		p.put("stale", "m-1", `"ann's"`) // ann's page, late
		p.has()
		a.outboxOf("default", "sharkfin").put("ok", "b-1", `1`)
		a.waiting(team, 1)

		// Without items there is nothing to ask, but ann's page still can't write as bob.
		a.ask("outbox_remove", map[string]any{"service": "sharkfin", "epoch": a.outboxOf("default", "sharkfin").epoch, "id": "b-1"})
		bob := a.outboxOf("default", "sharkfin")
		if got := a.signInAs(one, "default", "ann"); got.Status != "" {
			t.Errorf("nothing waits: %+v", got)
		}
		bob.put("stale", "b-2", `1`)

		// Removing a fort.
		a.open(team)
		if got := a.ask("remove_fort", map[string]any{"fort": team}); got.Waiting != 1 || a.Main() != team {
			t.Errorf("removing asks first: %+v, shows %s", got, a.Main())
		}
		q.has(`m-1"team's"`)
		if got := a.ask("remove_fort", map[string]any{"fort": team, "discard": 1}); got.Fort != "default" {
			t.Errorf("removed: %+v", got)
		}
		a.waiting(team, 0)
		if again := a.add("Team", two.URL); again != team {
			t.Fatalf("another key: %s", again)
		}
		a.open(team)
		a.signInAs(two, team, "ann")
		q.put("stale", "m-1", `"team's"`)
		q.has()
	})
}

func TestOutboxOverflow(t *testing.T) {
	a, f := launch(t, ":memory:"), testfort.New(t)
	a.signIn(f, "default")
	p := a.outboxOf("default", "sharkfin")
	p.put("too_large", "big", `"`+strings.Repeat("x", domain.OutboxItemBytes)+`"`)
	a.waiting("default", 0)
	large := `"` + strings.Repeat("x", domain.OutboxItemBytes-2) + `"`
	fits := domain.OutboxServiceBytes / domain.OutboxItemBytes
	for i := range fits {
		p.put("ok", fmt.Sprint("l-", i), large)
	}
	p.put("full", "one-more", `1`)
	p.put("ok", "l-0", large) // stored already
	a.waiting("default", fits)

	q := a.outboxOf("default", "flow") // has limits of its own
	for i := range domain.OutboxServiceItems {
		q.put("ok", fmt.Sprint("s-", i), `1`)
	}
	q.put("full", "one-more", `1`)
	a.waiting("default", fits+domain.OutboxServiceItems)
	q.remove("ok", "s-0")
	q.put("ok", "one-more", `1`)
}

// Of a fort without sign-in, and of one whose sign-in doesn't say who it is for.
func TestOutboxOwner(t *testing.T) {
	ctx, a := context.Background(), launch(t, ":memory:")
	owner := func(want string) {
		t.Helper()
		if got, err := a.outboxOwner(ctx, "default"); got != want || err != nil {
			t.Errorf("owner %q %v, want %q", got, err, want)
		}
	}
	store := func(s domain.OIDCSession) {
		t.Helper()
		s.FortName, s.ServerURL, s.IssuerURL = "default", "https://sf", "https://id"
		if err := a.db.UpsertOIDCSession(ctx, s); err != nil {
			t.Fatal(err)
		}
	}
	owner("")
	pylon := "http://127.0.0.1:1"
	a.db.UpsertFort(ctx, domain.Fort{Name: "default", Pylon: &pylon})
	owner("")
	a.db.UpsertFort(ctx, domain.Fort{Name: "default", Local: true})
	owner(localOwner)
	p := a.outboxOf("default", "sharkfin")
	p.put("ok", "m-1", `1`)
	store(domain.OIDCSession{}) // known, signed out
	owner("")
	store(domain.OIDCSession{OIDCToken: "opaque", IdentityJSON: `{"id":"u-1","username":"ann"}`})
	owner("service https://sf u-1")
	store(domain.OIDCSession{OIDCToken: "h.eyJzdWIiOiJhbm4ifQ.s", IdentityJSON: `{"id":"u-1"}`})
	owner("oidc https://id ann")
	store(domain.OIDCSession{OIDCToken: "opaque", OwnerSub: "kept"})
	owner("kept")
	// Whoever signs in, the local user's item isn't theirs.
	waiting, err := a.db.SignIn(ctx, domain.OIDCSession{FortName: "default", OwnerSub: "x"}, 0)
	if waiting != 1 || err != nil {
		t.Errorf("%d %v", waiting, err)
	}
	owner("kept")
}

// The desktop completes a sign-in by itself: then native code hears that it waits.
func TestHeldSignInReachesNativeCode(t *testing.T) {
	a, f := launch(t, ":memory:"), testfort.New(t)
	a.signInAs(f, "default", "ann")
	a.outboxOf("default", "sharkfin").put("ok", "m-1", `1`)
	f.Set(func() { f.Claims = map[string]any{"sub": "bob"} })
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	redirect := "http://" + ln.Addr().String() + "/auth/callback"
	ln.Close()
	got := a.call(200, "start_fort_login", map[string]string{"fort": "default", "fortUrl": f.URL, "redirectUri": redirect})
	callback := a.browser(got["auth_url"].(string))
	a.browser(callback)
	var other *domain.OtherAccount
	if err = <-a.signed; !errors.As(err, &other) || other.Waiting != 1 {
		t.Errorf("%v", err)
	}
	a.waiting("default", 1)
}
