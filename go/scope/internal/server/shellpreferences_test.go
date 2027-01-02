// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

func TestShellPreferencesBelongToTheUser(t *testing.T) {
	w := newWorld(t, time.Hour)
	change := func(cookie, body string, want int) {
		t.Helper()
		if got, _ := w.ask("PATCH", "/api/shell-preferences", cookie, body); got != want {
			t.Errorf("%.80s: %d, want %d", body, got, want)
		}
	}
	has := func(cookie string, want map[string]any) {
		t.Helper()
		if status, got := w.ask("GET", "/api/shell-preferences", cookie, ""); status != 200 || !reflect.DeepEqual(got["preferences"], any(want)) {
			t.Errorf("%d %v, want %v", status, got, want)
		}
	}
	has(w.alice, map[string]any{})
	change(w.alice, `{"changes":{"wf-theme":"light","wf-clock":"h12"}}`, 200)
	change(w.bob, `{"changes":{"wf-theme":"dark"}}`, 200)
	change(w.alice, `{"changes":{"wf-clock":null,"never-there":null}}`, 200)
	has(w.f.SignIn("alice"), map[string]any{"wf-theme": "light"}) // another browser of hers
	has(w.bob, map[string]any{"wf-theme": "dark"})

	// All or nothing.
	change(w.alice, `{"changes":{"wf-theme":"dark","big":"`+strings.Repeat("x", 256<<10+1)+`"}}`, 413)
	change(w.alice, `{"changes":{"":"x"}}`, 413)
	change(w.alice, `{"changes":{"wf-theme":1}}`, 400)
	has(w.alice, map[string]any{"wf-theme": "light"})

	r, _ := http.NewRequest("PATCH", w.url+"/api/shell-preferences", strings.NewReader(`{"changes":{"wf-theme":"dark"}}`))
	r.Header = http.Header{"Cookie": {w.alice}, "Origin": {"https://elsewhere.example"}, "Content-Type": {"application/json"}}
	resp, err := http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != 403 {
		t.Errorf("another site's page: %d", resp.StatusCode)
	}
	has(w.alice, map[string]any{"wf-theme": "light"})
}

// TestFirstPaint uses the page's real source, which the build keeps the html element of.
func TestFirstPaint(t *testing.T) {
	source, err := os.ReadFile("../../../../web/shell/index.html")
	if err != nil {
		t.Fatal(err)
	}
	const standard = `<html lang="en" data-theme="dark" data-void-theme="aurora">`
	f, _, s := setup(t)
	s.Web = fstest.MapFS{"index.html": {Data: source}}
	ctx, alice, bob := context.Background(), cookie(f.SignIn("alice")), cookie(f.SignIn("bob"))
	who, err := s.Auth.Session(ctx, "one", alice)
	if err != nil {
		t.Fatal(err)
	}
	page := func(h http.Header, want string) {
		t.Helper()
		for path, status := range map[string]int{"/": 200, "/index.html": 200, "/forts/one/chat": 404} {
			w := ask(s, "GET", path, h, "")
			if got := htmlTag.FindString(w.Body.String()); got != want || w.Code != status {
				t.Errorf("%s: %d %s, want %s", path, w.Code, got, want)
			}
			if got := w.Header().Get("Cache-Control"); got != "private, no-cache" {
				t.Errorf("%s: Cache-Control %q", path, got)
			}
			if strings.Replace(w.Body.String(), want, standard, 1) != string(source) {
				t.Errorf("%s: more than the html element changed", path)
			}
		}
	}
	save := func(theme, preset string) {
		t.Helper()
		if err := s.store.ForOwner(who.Owner).UpdateShellPreferences(ctx, map[string]*string{"wf-theme": &theme, "wf-void-theme": &preset}); err != nil {
			t.Fatal(err)
		}
	}
	page(alice, standard)
	save("light", `{"theme":"paper","knobs":{}}`)
	page(alice, `<html lang="en" data-theme="light" data-void-theme="paper">`)
	page(bob, standard)
	page(nil, standard)
	for _, bad := range []string{`{"theme":"\"><script>"}`, `{"theme":"$0"}`, `{"theme":7}`, `{not json`, `null`} {
		save(`light" onload="x`, bad)
		page(alice, standard)
	}
	if w := ask(s, "HEAD", "/", alice, ""); w.Code != 200 || w.Body.Len() != 0 {
		t.Errorf("HEAD: %d, %d bytes", w.Code, w.Body.Len())
	}
}

// slowSession never learns who is asking.
type slowSession struct{ Auth }

func (slowSession) Session(context.Context, string, http.Header) (domain.Caller, error) {
	time.Sleep(3 * lookLimit)
	return domain.Caller{}, domain.ErrUnavailable
}

func TestPageDoesNotWaitForTheLook(t *testing.T) {
	_, _, s := setup(t)
	s.Auth = slowSession{s.Auth}
	started := time.Now()
	if w := ask(s, "GET", "/", nil, ""); w.Code != 200 || w.Body.String() != "shell" {
		t.Errorf("%d %s", w.Code, w.Body)
	}
	if d := time.Since(started); d > 2*lookLimit {
		t.Errorf("waited %v", d)
	}
}
