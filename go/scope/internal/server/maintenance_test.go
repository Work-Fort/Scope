// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
)

func rollout(id, revision string) testfort.Notice {
	return testfort.Notice{ID: id, Issuer: "ops", Revision: revision, Kind: "MAINTENANCE_NOTICE_KIND_SCHEDULED_ROLLOUT",
		Severity: "MAINTENANCE_NOTICE_SEVERITY_WARNING", Title: "Update tonight", Body: "<b>One</b> restart.", Expires: time.Now().Add(time.Hour)}
}

// shown are the notices that a caller's page gets, as id@revision.
func shown(t *testing.T, s *Server, fort string, h http.Header) string {
	t.Helper()
	w := ask(s, "GET", "/forts/"+fort+"/api/services", h, "")
	var got struct {
		Notices []struct{ ID, Revision string } `json:"maintenance_notices"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil || w.Code != 200 {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	var out []string
	for _, n := range got.Notices {
		out = append(out, n.ID+"@"+n.Revision)
	}
	return strings.Join(out, " ")
}

// ownPage is a request of the shell's own page.
func ownPage(cookie string) http.Header {
	h := http.Header{"Origin": {"http://example.com"}, "Content-Type": {"application/json"}}
	if cookie != "" {
		h.Set("Cookie", cookie)
	}
	return h
}

// TestMaintenanceNoticeIsolation is the server's half: who gets a notice, and whom a
// dismissal is for. The page's half is in web/shell/src/stores/maintenance-notices.test.ts.
func TestMaintenanceNoticeIsolation(t *testing.T) {
	for _, embedded := range []bool{true, false} {
		t.Run(fmt.Sprintf("embedded=%v", embedded), func(t *testing.T) {
			f, _, s := setup(t)
			if err := s.Store.UpsertFort(context.Background(), domain.Fort{Name: "one", Pylon: &f.URL, Local: embedded, Embedded: embedded}); err != nil {
				t.Fatal(err)
			}
			alice, bob := f.SignIn("alice"), f.SignIn("bob")
			want := func(who, cookie, notices string) {
				t.Helper()
				h := http.Header{}
				if cookie != "" {
					h.Set("Cookie", cookie)
				}
				if got := shown(t, s, "one", h); got != notices {
					t.Errorf("%s gets %q, want %q", who, got, notices)
				}
			}
			// again drops what is kept for a few seconds.
			again := func() {
				for _, name := range []string{"alice", "bob"} {
					s.state("one").Recheck("sf-" + name)
				}
			}
			dismiss := func(cookie, id, body string) int {
				t.Helper()
				return ask(s, "POST", "/forts/one/api/maintenance-notices/"+id+"/dismiss", ownPage(cookie), body).Code
			}

			extra := rollout("a", "3")
			extra.Extra = "https://evil.example"
			f.Notices.Publish(extra, map[string]any{"id": "broken", "issuer": "ops", "revision": "x"}, "broken", map[string]any{"id": "no-issuer", "revision": "1"}, rollout("b", "9007199254740993"))
			want("alice", alice, "a@3 b@9007199254740993")
			want("bob", bob, "a@3 b@9007199254740993")
			want("nobody", "", "")
			want("a session that ended", testfort.Cookie+"gone", "")
			if got := shown(t, s, "two", cookie(alice)); got != "" {
				t.Errorf("another fort shows %q", got)
			}
			body := ask(s, "GET", "/forts/one/api/services", cookie(alice), "").Body.String()
			if strings.Contains(body, "evil.example") || !strings.Contains(body, `"name":"sharkfin"`) || !strings.Contains(body, "MAINTENANCE_NOTICE_SEVERITY_WARNING") {
				t.Errorf("the answer: %s", body)
			}
			if body := ask(s, "GET", "/api/services", cookie(alice), "").Body.String(); strings.Contains(body, "maintenance") {
				t.Errorf("/api/services: %s", body)
			}

			// Only the one who dismissed it, and at once.
			if got := dismiss(alice, "a", `{"issuer":"ops","revision":"3","subject":"bob"}`); got != 204 {
				t.Fatalf("dismiss: %d", got)
			}
			want("alice after the dismissal", alice, "b@9007199254740993")
			again()
			want("bob after alice's dismissal", bob, "a@3 b@9007199254740993")
			if got := f.Notices.Dismissals(); len(got) != 1 || got[0] != `sf-alice /api/maintenance-notices/a/dismiss {"issuer":"ops","revision":"3"}` {
				t.Errorf("Pylon got %q", got)
			}
			if got := dismiss(bob, "b", `{"issuer":"ops","revision":"9007199254740993"}`); got != 204 {
				t.Errorf("a large revision: %d", got)
			}
			want("bob", bob, "a@3")

			// A higher revision shows again; the old one can't be dismissed any more.
			f.Notices.Publish(rollout("a", "4"))
			again()
			want("alice, revision 4", alice, "a@4")
			if got := dismiss(alice, "a", `{"issuer":"ops","revision":"3"}`); got != 409 {
				t.Errorf("an old revision: %d", got)
			}
			want("alice, revision 4 again", alice, "a@4")

			// Revoked or expired.
			f.Notices.Publish()
			again()
			want("alice, later", alice, "")
		})
	}
}

// TestDismissalRequest: only the signed-in caller's own page, and only what Pylon's contract has.
func TestDismissalRequest(t *testing.T) {
	f, _, s := setup(t)
	alice := f.SignIn("alice")
	f.Notices.Publish(rollout("a", "1"))
	const path, good = "/forts/one/api/maintenance-notices/a/dismiss", `{"issuer":"ops","revision":"1"}`
	with := func(key, value string) http.Header { h := ownPage(alice); h.Set(key, value); return h }
	noOrigin := ownPage(alice)
	noOrigin.Del("Origin")
	for name, c := range map[string]struct {
		method, path string
		header       http.Header
		body         string
		want         int
	}{
		"another origin":    {"POST", path, with("Origin", "https://evil.example"), good, 403},
		"the same site":     {"POST", path, with("Sec-Fetch-Site", "same-site"), good, 403},
		"no origin":         {"POST", path, noOrigin, good, 403},
		"a form":            {"POST", path, with("Content-Type", "text/plain"), good, 415},
		"no session":        {"POST", path, ownPage(""), good, 401},
		"an ended session":  {"POST", path, ownPage(testfort.Cookie + "gone"), good, 401},
		"a fort without it": {"POST", strings.Replace(path, "one", "two", 1), ownPage(alice), good, 401},
		"GET":               {"GET", path, ownPage(alice), "", 405},
		"no JSON":           {"POST", path, ownPage(alice), "x", 400},
		"no issuer":         {"POST", path, ownPage(alice), `{"revision":"1"}`, 400},
		"no revision":       {"POST", path, ownPage(alice), `{"issuer":"ops"}`, 400},
		"a wrong revision":  {"POST", path, ownPage(alice), `{"issuer":"ops","revision":"-1"}`, 400},
		"no ID":             {"POST", "/forts/one/api/maintenance-notices//dismiss", ownPage(alice), good, 400},
		"dots":              {"POST", "/forts/one/api/maintenance-notices/%2e%2e/dismiss", ownPage(alice), good, 400},
		"a slash":           {"POST", "/forts/one/api/maintenance-notices/a%2Fb/dismiss", ownPage(alice), good, 400},
		"another path":      {"POST", "/forts/one/api/maintenance-notices/a/b/dismiss", ownPage(alice), good, 404},
		"no action":         {"POST", "/forts/one/api/maintenance-notices/a", ownPage(alice), good, 404},
	} {
		if w := ask(s, c.method, c.path, c.header, c.body); w.Code != c.want {
			t.Errorf("%s: %d %s, want %d", name, w.Code, w.Body, c.want)
		}
	}
	if got := f.Notices.Dismissals(); len(got) != 0 {
		t.Errorf("reached Pylon: %q", got)
	}
	// The control, with an ID that has to be escaped.
	f.Notices.Publish(rollout("a b?", "1"))
	if w := ask(s, "POST", "/forts/one/api/maintenance-notices/a%20b%3F/dismiss", ownPage(alice), good); w.Code != 204 {
		t.Errorf("control: %d %s", w.Code, w.Body)
	}
}

// TestNoticesAreNotPushed: every shell of the fort gets the same services_changed, so
// nothing of one caller may be in it.
func TestNoticesAreNotPushed(t *testing.T) {
	w := newWorld(t, time.Hour)
	w.f.Notices.Publish(rollout("a", "1"))
	c, _ := w.dial(w.bob, w.url)
	w.ask("GET", "/forts/one/api/services", w.alice, "")
	first, _ := json.Marshal(w.next(c, "services_changed"))
	w.next(c, "service_badges")
	// The background looks with a user's token, whose answer has notices.
	w.s.Forget("one")
	w.next(c, "services_changed")
	w.s.refresh(context.Background(), "one", "sf-alice")
	second, _ := json.Marshal(w.next(c, "services_changed"))
	for _, b := range [][]byte{first, second} {
		if !strings.Contains(string(b), "sharkfin") || strings.Contains(string(b), "Update tonight") {
			t.Errorf("pushed: %s", b)
		}
	}
}

// TestNoticesWhilePylonIsDown: a dismissed notice stays away, and the hosted services stay.
func TestNoticesWhilePylonIsDown(t *testing.T) {
	f, _, s := setup(t)
	alice := f.SignIn("alice")
	f.Notices.Publish(rollout("a", "1"))
	if got := shown(t, s, "one", cookie(alice)); got != "a@1" {
		t.Fatalf("control: %q", got)
	}
	d := s.state("one")
	d.Recheck("sf-alice")
	gone := "http://127.0.0.1:1"
	got := d.ForCaller(context.Background(), domain.Fort{Name: "one", Pylon: &gone}, "sf-alice")
	if len(got.Notices) != 0 || len(got.Hosted) != 1 {
		t.Errorf("got %+v", got)
	}
}
