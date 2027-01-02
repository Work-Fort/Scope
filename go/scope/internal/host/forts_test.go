// SPDX-License-Identifier: Apache-2.0

package host

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
)

// soon is far below every timeout of a request to a fort.
const soon = 2 * time.Second

func (a *app) within(limit time.Duration, what string, f func()) {
	a.t.Helper()
	start := time.Now()
	f()
	if took := time.Since(start); took > limit {
		a.t.Errorf("%s took %s", what, took)
	}
}

func (a *app) add(name, address string) string {
	a.t.Helper()
	return a.call(200, "add_fort", map[string]string{"name": name, "url": address})["fort"].(string)
}

func (a *app) open(fort string) {
	a.t.Helper()
	a.call(200, "switch_fort", map[string]string{"fort": fort})
}

// listed is what /api/forts says: "key label signed_in".
func (a *app) listed() (out []string) {
	a.t.Helper()
	var all []struct {
		Name, Label string
		SignedIn    bool `json:"signed_in"`
	}
	if err := json.Unmarshal([]byte(a.want(200, "/api/forts")), &all); err != nil {
		a.t.Fatal(err)
	}
	for _, f := range all {
		out = append(out, fmt.Sprint(f.Name, "|", f.Label, "|", f.SignedIn))
	}
	return out
}

func (a *app) wantForts(want ...string) {
	a.t.Helper()
	if got := a.listed(); !slices.Equal(got, want) {
		a.t.Fatalf("forts: %q, want %q", got, want)
	}
}

// shell opens /ws/shell for a fort; status is that of a refusal.
func (a *app) shell(fort string) (c *websocket.Conn, status int) {
	a.t.Helper()
	dial, host := a.addr()
	h := a.header()
	h.Del(loopback.TokenHeader)
	h.Set("Host", host)
	d := websocket.Dialer{Subprotocols: []string{loopback.Protocol, loopback.TokenProtocol + a.boot.Token}, HandshakeTimeout: 10 * time.Second}
	c, resp, err := d.Dial("ws://"+dial+"/ws/shell?fort="+fort, h)
	if err != nil {
		if resp == nil {
			a.t.Fatal(err)
		}
		return nil, resp.StatusCode
	}
	a.t.Cleanup(func() { c.Close() })
	c.SetReadDeadline(time.Now().Add(15 * time.Second))
	return c, 0
}

// live opens /ws/shell for a fort and waits until it hears of every change: the server
// subscribes it after the handshake, and only then sends the first state, which ends with
// the badges. Something that happens before that would reach the bell but not the shell.
func (a *app) live(fort string) *websocket.Conn {
	a.t.Helper()
	c, status := a.shell(fort)
	if c == nil {
		a.t.Fatalf("no shell: %d", status)
	}
	a.hear(c, "service_badges")
	return c
}

// hear reads up to a frame of a kind, and fails on one that has any of never.
func (a *app) hear(c *websocket.Conn, kind string, never ...string) string {
	a.t.Helper()
	for {
		_, b, err := c.ReadMessage()
		if err != nil {
			a.t.Fatalf("waiting for %s: %v", kind, err)
		}
		for _, x := range never {
			if strings.Contains(string(b), x) {
				a.t.Errorf("another fort's %s: %s", x, b)
			}
		}
		if strings.Contains(string(b), `"type":"`+kind+`"`) {
			return string(b)
		}
	}
}

func (a *app) notify(f *testfort.Fort, frame string) {
	a.t.Helper()
	for end := time.Now().Add(15 * time.Second); f.Notify(frame) == 0; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			a.t.Fatal("no notification stream")
		}
	}
}

// stuck takes requests and never answers.
func stuck(t *testing.T) string {
	end := make(chan struct{})
	s := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-end:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(func() { close(end); s.Close() })
	return s.URL
}

// signedInAt stores a sign-in whose token has to be refreshed at once.
func signedInAt(a *app, fort, address string) {
	a.t.Helper()
	old := "x." + base64.RawURLEncoding.EncodeToString([]byte(`{"exp":1}`)) + ".x"
	if err := a.db.UpsertOIDCSession(context.Background(), domain.OIDCSession{FortName: fort, ServerURL: address, PylonURL: address, IssuerURL: address,
		ClientID: "c", RedirectURI: system, SessionToken: "stuck-session", OIDCToken: old, OIDCRefreshToken: "r"}); err != nil {
		a.t.Fatal(err)
	}
	a.account.Changed(fort)
}

func TestAddSwitchRenameRemove(t *testing.T) {
	db := filepath.Join(t.TempDir(), "scope.db")
	one, two := testfort.New(t), testfort.New(t)
	changed := make(chan struct{}, 100)
	a := launchWith(t, db, func(o *Options) { o.FortsChanged = func() { changed <- struct{}{} } })
	for _, c := range fortCommands {
		if !slices.Contains(a.boot.Capabilities, c) {
			t.Errorf("%s isn't offered", c)
		}
	}
	if a.Main() != "default" {
		t.Fatalf("first fort: %s", a.Main())
	}
	a.wantForts()
	a.signIn(one, "default")
	host := strings.TrimPrefix(one.URL, "http://")
	a.wantForts("default|" + host + "|true") // a fort without a name goes by its address

	key := a.add("  Zoé's   Team ", two.URL+"/")
	if key != "zo-s-team" {
		t.Errorf("key %q", key)
	}
	a.wantForts("default|"+host+"|true", "zo-s-team|Zoé's Team|false")
	if a.Main() != "default" {
		t.Error("adding a fort opened it")
	}
	if got := two.Take(); len(got) != 0 {
		t.Errorf("adding a fort asked it: %+v", got)
	}
	a.open(key)
	a.signIn(two, key)
	if a.Main() != key || !a.authenticated(key) || !a.authenticated("default") {
		t.Error("not signed in to both")
	}

	a.call(200, "rename_fort", map[string]string{"fort": "default", "name": "Alpha"})
	a.wantForts("default|Alpha|true", "zo-s-team|Zoé's Team|true")
	if a.Label(context.Background(), key) != "Zoé's Team" {
		t.Error("label")
	}
	for len(changed) > 0 {
		<-changed
	}

	// The next launch shows the same fort.
	a.Close()
	a = launch(t, db)
	if a.Main() != key {
		t.Fatalf("shows %s after a restart", a.Main())
	}
	a.wantForts("default|Alpha|true", "zo-s-team|Zoé's Team|true")
	a.call(200, "rename_fort", map[string]string{"fort": "default", "name": ""})
	a.wantForts("default|"+host+"|true", "zo-s-team|Zoé's Team|true")

	// Removing the one that is shown opens another.
	before, _ := a.db.OIDCSession(context.Background(), key)
	if got := a.call(200, "remove_fort", map[string]string{"fort": key})["fort"]; got != "default" || a.Main() != "default" {
		t.Errorf("then shows %v, %s", got, a.Main())
	}
	a.wantForts("default|" + host + "|true")
	if s, err := a.db.OIDCSession(context.Background(), key); s != nil || err != nil {
		t.Errorf("the sign-in is still stored: %v", err)
	}
	r, _ := http.NewRequest("GET", before.ServerURL+"/api/v1/auth/session", nil)
	r.Header.Set("Authorization", "Bearer "+before.SessionToken)
	if resp, err := http.DefaultClient.Do(r); err != nil || resp.StatusCode != 401 {
		t.Errorf("the session wasn't revoked: %v", err)
	} else {
		resp.Body.Close()
	}
	a.call(422, "switch_fort", map[string]string{"fort": key})
	a.call(200, "remove_fort", map[string]string{"fort": key}) // twice
	if !a.authenticated("default") {
		t.Error("removing one fort signed out of another")
	}
	// The last one, too.
	if got := a.call(200, "remove_fort", map[string]string{"fort": "default"})["fort"]; got != "default" {
		t.Errorf("then shows %v", got)
	}
	a.wantForts()
	a.want(401, messages)
}

func TestFortCommandsRefuse(t *testing.T) {
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"))
	a.add("One", "https://One.example/")
	refuse := func(command, name, address string) {
		t.Helper()
		if got := a.call(422, command, map[string]string{"name": name, "url": address, "fort": "one"})["error"]; got == nil || got == "" {
			t.Errorf("%s %q %q: no reason", command, name, address)
		}
	}
	for _, address := range []string{"", " ", "ftp://x.example", "javascript:alert(1)", "https://", "https://u:p@x.example", "https://x.example/?q=1",
		"https://x.example/#a", "one.example", "http://one.example", "https://ONE.example"} {
		refuse("add_fort", "", address)
	}
	refuse("add_fort", "one", "other.example")
	refuse("add_fort", strings.Repeat("x", maxLabel+1), "other.example")
	refuse("add_fort", "a\u202eb", "other.example") // would turn the text after it around
	a.wantForts("one|One|false")

	a.add("Two", "two.example")
	refuse("rename_fort", "TWO", "")
	refuse("rename_fort", strings.Repeat("x", maxLabel+1), "")
	a.call(422, "rename_fort", map[string]string{"fort": "gone", "name": "x"})
	a.call(422, "switch_fort", map[string]string{"fort": "gone"})
	a.call(422, "remove_fort", map[string]string{"fort": localFort})
	// Names that mean something else can't be taken.
	for label, want := range map[string]string{"Default": "default-2", "Local": "local-2", "Two!": "two-2", "日本": "fort"} {
		if key := a.add(label, strings.ToLower(fmt.Sprintf("%x.example", label))); key != want {
			t.Errorf("%s: key %q, want %q", label, key, want)
		}
	}

	// As with every command, only the page may ask.
	body := `{"command":"remove_fort","args":{"fort":"two"}}`
	for name, change := range map[string]func(http.Header){
		"no token":     func(h http.Header) { h.Del(loopback.TokenHeader) },
		"no cookie":    func(h http.Header) { h.Del("Cookie") },
		"other origin": func(h http.Header) { h.Set("Origin", "https://evil.example"); h.Set("Sec-Fetch-Site", "cross-site") },
	} {
		h := a.header()
		change(h)
		if got, _, _ := a.send("POST", "/_host/invoke", body, h); got != 401 && got != 403 {
			t.Errorf("%s: %d", name, got)
		}
	}
	if !slices.Contains(a.listed(), "two|Two|false") {
		t.Error("removed by someone else")
	}
}

func TestLocalFortStays(t *testing.T) {
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"))
	if err := a.SaveSignIn(context.Background(), localFort, "http://127.0.0.1:17000", "http://127.0.0.1:17001", "scope", "http://127.0.0.1:0/cb"); err != nil {
		t.Fatal(err)
	}
	a.call(422, "remove_fort", map[string]string{"fort": localFort})
	a.wantForts("local|Local WorkFort|false")
	a.open(localFort)
	if a.Main() != localFort {
		t.Error("not opened")
	}
}

// TestFortsNameTheirIssuer: the app's page tells by it who keeps the accounts of a fort.
func TestFortsNameTheirIssuer(t *testing.T) {
	a := launch(t, filepath.Join(t.TempDir(), "scope.db"))
	added := a.add("No sign-in", "https://new.example.com")
	const issuer = "https://auth.wfort.cc/realms/acme"
	// Without a token: who signs people in is known to a signed-out fort too.
	if err := a.db.UpsertOIDCSession(context.Background(), domain.OIDCSession{FortName: "acme", ServerURL: "https://fort.acme.com",
		PylonURL: "https://fort.acme.com", IssuerURL: issuer, ClientID: "c", RedirectURI: system}); err != nil {
		t.Fatal(err)
	}
	var all []map[string]any
	if err := json.Unmarshal([]byte(a.want(200, "/api/forts")), &all); err != nil {
		t.Fatal(err)
	}
	got := map[string]any{}
	for _, f := range all {
		if v, there := f["oidc_issuer"]; there {
			got[f["name"].(string)] = v
		} else {
			got[f["name"].(string)] = nil
		}
	}
	if want := map[string]any{"acme": issuer, added: nil}; !reflect.DeepEqual(got, want) {
		t.Errorf("issuers: %v, want %v", got, want)
	}
}

// TestFortsShareNothing: what one fort sends and what is done with it never shows in another.
func TestFortsShareNothing(t *testing.T) {
	ctx := context.Background()
	one, two, a := testfort.New(t), testfort.New(t), launch(t, filepath.Join(t.TempDir(), "scope.db"))
	a.signIn(one, "default")
	key := a.add("Two", two.URL)
	two.SignIn("x") // sessions of both have distinct names
	a.signIn(two, key)

	first := a.live("default")
	a.notify(one, `{"title":"From one","id":"7"}`)
	a.hear(first, "notification")
	if _, status := a.shell(key); status != http.StatusConflict {
		t.Errorf("a shell of a fort that isn't shown: %d", status)
	}
	if got := two.Notify(`{"type":"ping"}`); got != 0 {
		t.Error("streams of a fort that isn't shown")
	}

	a.open(key)
	for err := error(nil); err == nil; { // the earlier page's shell ends
		_, _, err = first.ReadMessage()
		if e, ok := err.(interface{ Timeout() bool }); ok && e.Timeout() {
			t.Fatal("the shell of the earlier fort goes on")
		}
	}
	if _, status := a.shell("default"); status != http.StatusConflict {
		t.Errorf("a late page of the earlier fort: %d", status)
	}
	second := a.live(key)
	// The same message id, at another fort.
	a.notify(two, `{"title":"From two","id":"7"}`)
	a.hear(second, "notification", "From one")
	for end := time.Now().Add(10 * time.Second); one.Notify(`{"title":"Late","id":"8"}`) != 0; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the streams of the earlier fort go on")
		}
	}

	bell := func(fort, want, never string) {
		t.Helper()
		s := a.want(200, "/api/notifications?fort="+fort)
		if !strings.Contains(s, want) || strings.Contains(s, never) {
			t.Errorf("the bell of %s: %s", fort, s)
		}
	}
	bell("default", "From one", "From two")
	bell(key, "From two", "From one")
	bell("", "From two", "From one") // the one that is shown

	// A push wake for a fort that isn't shown goes to its own bell only.
	a.ApplyFrame(ctx, "default", "sharkfin", []byte(`{"title":"Woken","id":"9"}`))
	a.ApplyFrame(ctx, key, "sharkfin", []byte(`{"title":"Shown","id":"10"}`))
	if s := a.hear(second, "notification", "Woken"); !strings.Contains(s, "Shown") {
		t.Errorf("heard %s", s)
	}
	bell("default", "Woken", "Shown")

	h := a.header()
	h.Set("Content-Type", "application/json")
	put := func(method, path, body string) {
		t.Helper()
		if got, _, s := a.send(method, path, body, h); got/100 != 2 {
			t.Fatalf("%s %s: %d %q", method, path, got, s)
		}
	}
	put("PUT", "/api/preferences/sharkfin?fort="+key, `{"level":"mute"}`)
	if s := a.want(200, "/api/preferences/sharkfin?fort=default"); strings.Contains(s, "mute") {
		t.Errorf("one fort's level is the other's: %s", s)
	}
	if s := a.want(200, "/api/preferences/sharkfin?fort="+key); !strings.Contains(s, "mute") {
		t.Errorf("the level: %s", s)
	}
	if err := a.MarkSourceRead(ctx, "", "sharkfin", 7); err != nil {
		t.Fatal(err)
	}
	unread := func(fort string) int64 {
		n, err := a.db.ForOwner(domain.Owner{Fort: fort}).UnreadCount(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	if unread(key) != 1 || unread("default") == 0 {
		t.Errorf("unread: %d and %d", unread(key), unread("default"))
	}

	// Native parts stay with their fort, whichever is shown.
	one.Take()
	two.Take()
	if status, _, err := a.Port("default").Call(ctx, "sharkfin", "POST", "/api/v1/messages", []byte(`{}`)); err != nil || status/100 != 2 {
		t.Fatalf("call: %d %v", status, err)
	}
	if x, y := len(one.Take()), len(two.Take()); x == 0 || y != 0 {
		t.Errorf("an answer for one: one saw %d requests, two %d", x, y)
	}

	// What was removed doesn't come back with the next fort of that name.
	a.call(200, "remove_fort", map[string]string{"fort": key})
	if again := a.add("Two", two.URL); again != key {
		t.Fatalf("key %q", again)
	}
	if s := a.want(200, "/api/notifications?fort="+key); strings.Contains(s, "From two") || strings.Contains(s, "Shown") {
		t.Errorf("notifications of the removed fort: %s", s)
	}
	if s := a.want(200, "/api/preferences/sharkfin?fort="+key); strings.Contains(s, "mute") {
		t.Errorf("the level of the removed fort: %s", s)
	}
	bell("default", "From one", "From two")
}

func TestRemovedFortsBadges(t *testing.T) {
	ctx := context.Background()
	f, a := testfort.New(t), launch(t, filepath.Join(t.TempDir(), "scope.db"))
	a.signIn(f, "default")
	c, _ := a.shell("default")
	if c == nil {
		t.Fatal("no shell")
	}
	a.notify(f, `{"type":"badge","count":3}`)
	// The shell may connect or learn of the service after the badge came: then it is
	// among all counts, and no frame of its own follows.
	for {
		_, b, err := c.ReadMessage()
		if err != nil {
			t.Fatalf("waiting for the badge: %v", err)
		}
		if s := string(b); strings.Contains(s, `"type":"service_badge`) && strings.Contains(s, `"sharkfin"`) {
			break
		}
	}
	a.call(200, "remove_fort", map[string]string{"fort": "default"})
	if c, _ = a.shell("default"); c == nil {
		t.Fatal("no shell")
	}
	if s := a.hear(c, "service_badges"); strings.Contains(s, "sharkfin") {
		t.Errorf("badges of the removed fort: %s", s)
	}
	if n, _ := a.db.UnreadCount(ctx); n != 0 {
		t.Errorf("%d unread", n)
	}
}

// TestStuckFortHoldsNothingUp: a fort that takes requests and never answers is shown at the
// start. Everything about other forts goes on, and so does leaving and removing it.
func TestStuckFortHoldsNothingUp(t *testing.T) {
	db := filepath.Join(t.TempDir(), "scope.db")
	good, address := testfort.New(t), stuck(t)
	a := launch(t, db)
	a.signIn(good, "good")
	signedInAt(a, "bad", address)
	a.open("bad")
	a.Close()

	a = launch(t, db)
	a.within(soon, "the list", func() { a.listed() })
	if a.Main() != "bad" {
		t.Fatalf("shows %s", a.Main())
	}
	time.Sleep(100 * time.Millisecond) // its token is being refreshed, its services asked for
	a.within(soon, "a request to another fort", func() { a.want(200, strings.Replace(messages, "default", "good", 1)) })
	a.within(soon, "checking the sign-in of another", func() {
		if !a.authenticated("good") {
			t.Error("signed out")
		}
	})
	a.within(soon, "adding", func() { a.add("Third", good.URL+"/third") })
	a.within(soon, "signing in to another", func() { a.signIn(good, "third") })
	a.within(soon, "opening another", func() { a.open("good") })
	a.within(soon, "its services", func() {
		if s := a.want(200, "/api/services"); !strings.Contains(s, "sharkfin") {
			t.Errorf("services: %s", s)
		}
	})
	a.within(soon, "its stream", func() { a.notify(good, `{"title":"Here","id":"1"}`) })
	a.within(soon, "opening the stuck one", func() { a.open("bad") })
	a.within(soon, "leaving it", func() { a.open("good") })
	// It is asked to end the session, but not for long.
	a.within(revokeLimit+soon, "removing it", func() { a.call(200, "remove_fort", map[string]string{"fort": "bad"}) })
	if slices.ContainsFunc(a.listed(), func(s string) bool { return strings.HasPrefix(s, "bad|") }) {
		t.Error("still there")
	}
	a.within(soon, "closing", func() { a.Close() })
}

const revokeLimit = 5 * time.Second // account's

// TestRemovingDoesNotWaitForTheFort: everything on this device is done while the fort is
// still being asked to end the session, so a slow disk doesn't add to a slow fort.
func TestRemovingDoesNotWaitForTheFort(t *testing.T) {
	asked, answer := make(chan struct{}), make(chan struct{})
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete {
			close(asked)
			select {
			case <-answer:
			case <-r.Context().Done():
				t.Error("gave up on the fort before it answered")
			}
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(s.Close)
	changed := make(chan struct{}, 8)
	a := launchWith(t, filepath.Join(t.TempDir(), "scope.db"), func(o *Options) { o.FortsChanged = func() { changed <- struct{}{} } })
	signedInAt(a, "bad", s.URL)

	removed := make(chan error, 1)
	go func() {
		_, _, err := a.removeFort(context.Background(), "bad", 0)
		removed <- err
	}()
	<-asked
	deadline := time.After(soon)
	for slices.ContainsFunc(a.listed(), func(s string) bool { return strings.HasPrefix(s, "bad|") }) {
		select {
		case <-changed:
		case <-deadline:
			t.Fatal("still there while the fort is asked")
		}
	}
	a.within(soon, "adding another", func() { a.add("Other", "https://other.example.com") })
	select {
	case err := <-removed:
		t.Fatalf("didn't wait for the fort to end the session: %v", err)
	default:
	}
	close(answer)
	if err := <-removed; err != nil {
		t.Fatal(err)
	}
}

func TestCheckFort(t *testing.T) {
	f, a := testfort.New(t), launch(t, filepath.Join(t.TempDir(), "scope.db"))
	gone := httptest.NewServer(nil)
	gone.Close()
	a.add("up", f.URL)
	a.add("gone", gone.URL)
	a.add("stuck", stuck(t))
	a.within(5*time.Second, "checking", func() {
		for fort, want := range map[string]bool{"up": true, "gone": false, "stuck": false, "unknown": false} {
			if got := a.call(200, "check_fort", map[string]string{"fort": fort}); !reflect.DeepEqual(got, map[string]any{"reachable": want}) {
				t.Errorf("%s: %v", fort, got)
			}
		}
	})
	for _, r := range f.Take() {
		if r.Bearer != "" || r.Cookie != "" {
			t.Errorf("the check sent a secret: %+v", r)
		}
	}
}
