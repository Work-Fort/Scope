// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/browserbridge"
)

// setup is a setup window without its window.
type setup struct {
	*browserSetup
	grants          *browserbridge.Grants
	created, closed int
}

func newSetup(t *testing.T) *setup {
	grants, err := browserbridge.OpenGrants(t.Context(), browserbridge.GrantFile{Path: filepath.Join(t.TempDir(), grantsFile)}, nil)
	if err != nil {
		t.Fatal(err)
	}
	s := &setup{grants: grants}
	s.browserSetup = &browserSetup{grants: grants, now: time.Now, theme: func(context.Context) string { return "light" },
		adding: func() error { return nil }, created: func(id string) {
			if s.created++; id != s.grants.List()[0].ID {
				t.Errorf("made %q", id)
			}
		}, close: func() { s.closed++ }}
	return s
}

func (s *setup) create(t *testing.T, args string) error {
	t.Helper()
	_, err := s.invoke(t.Context(), "new_browser_create", json.RawMessage(args))
	return err
}

// The main page runs the interfaces of the fort's services: all it can do is show the window.
func TestMainPageCantCreateBrowsers(t *testing.T) {
	a := parts(t)
	can := a.host.Bootstrap().Capabilities
	if slices.Contains(can, openNewBrowser) != hasIsolatedBrowsers {
		t.Errorf("%s offered: %t", openNewBrowser, !hasIsolatedBrowsers)
	}
	args := json.RawMessage(`{"any_website":true,"term":"until_revoked"}`)
	for _, c := range newBrowserCommands {
		if slices.Contains(can, c) {
			t.Errorf("the main page may call %s", c)
		}
		if _, err := a.answer(t.Context(), c, args); err == nil {
			t.Errorf("%s was answered", c)
		}
		if _, err := a.newBrowser.invokeMain(t.Context(), c, args); err == nil {
			t.Errorf("%s was answered as the main page's", c)
		}
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("%s could be given to the main page", c)
				}
			}()
			a.route([]string{c}, a.answer)
		}()
	}
	for _, c := range can {
		if strings.HasPrefix(c, "new_browser_") && c != openNewBrowser {
			t.Errorf("unexpected %s", c)
		}
	}
	if !hasIsolatedBrowsers {
		return
	}
	if got := a.browsers.isolated.Grants.List(); len(got) != 0 {
		t.Errorf("grants: %+v", got)
	}
	s, err := a.newBrowser.serve()
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	window, main := s.Bootstrap(), a.host.Bootstrap()
	if !slices.Equal(window.Capabilities, newBrowserCommands) || window.Origin == main.Origin || window.Token == main.Token {
		t.Errorf("the window's server: %v", window.Capabilities)
	}
}

func TestCreateABrowser(t *testing.T) {
	const local = "2006-01-02T15:04"
	date := time.Now().AddDate(1, 0, 0).Truncate(time.Minute)
	for term, want := range map[string]browserbridge.Policy{
		`"term":"session"`: browserbridge.ThisSession(),
		fmt.Sprintf(`"term":"until","until":%q`, date.Format(local)): browserbridge.UntilTime(date),
		`"term":"until_revoked"`:                                     browserbridge.UntilRevoked(),
	} {
		for _, anyWebsite := range []bool{false, true} {
			for _, downloads := range []bool{false, true} {
				for _, orders := range []bool{false, true} {
					websites, origins := `["HTTPS://Shop.example:443/cart?x=1","http://pay.example:8080","https://shop.example"]`, []string{shop, "http://pay.example:8080"}
					if anyWebsite {
						websites, origins = `[]`, nil
					}
					args := fmt.Sprintf(`{"any_website":%t,"websites":%s,"allow_downloads":%t,"place_orders":%t,%s}`, anyWebsite, websites, downloads, orders, term)
					s := newSetup(t)
					if err := s.create(t, args); err != nil {
						t.Errorf("%s: %v", args, err)
						continue
					}
					ordering := browserbridge.Policy{Term: browserbridge.TermNone}
					if orders {
						ordering = want
					}
					list := s.grants.List()
					if len(list) != 1 {
						t.Fatalf("%s: %+v", args, list)
					}
					if g := list[0]; !slices.Equal(g.Origins, origins) || len(g.PopupOrigins) != 0 || g.AllowAnyOrigin != anyWebsite ||
						g.AllowDownloads != downloads || g.Control != want || g.Ordering != ordering {
						t.Errorf("%s: %+v", args, g)
					}
					if s.created != 1 || s.closed != 1 {
						t.Errorf("%s: looked for devices %d times, closed %d times", args, s.created, s.closed)
					}
				}
			}
		}
	}
}

func TestRefusedBrowsers(t *testing.T) {
	s := newSetup(t)
	for name, args := range map[string]string{
		"nothing":               ``,
		"no choices":            `{}`,
		"no website":            `{"term":"session"}`,
		"an empty list":         `{"websites":[],"term":"session"}`,
		"any and a list":        `{"any_website":true,"websites":["https://shop.example"],"term":"session"}`,
		"a file":                `{"websites":["file:///etc/passwd"],"term":"session"}`,
		"a password":            `{"websites":["https://me:pw@shop.example"],"term":"session"}`,
		"one bad website":       `{"websites":["https://shop.example","chrome://settings"],"term":"session"}`,
		"no term":               `{"websites":["https://shop.example"]}`,
		"an unknown term":       `{"websites":["https://shop.example"],"term":"forever"}`,
		"no date":               `{"websites":["https://shop.example"],"term":"until"}`,
		"a bad date":            `{"websites":["https://shop.example"],"term":"until","until":"tomorrow"}`,
		"the past":              `{"websites":["https://shop.example"],"term":"until","until":"2020-01-01T00:00"}`,
		"a date without a term": `{"websites":["https://shop.example"],"term":"session","until":"2099-01-01T00:00"}`,
		"an unknown choice":     `{"websites":["https://shop.example"],"term":"session","allow_popups":true}`,
	} {
		if err := s.create(t, args); err == nil {
			t.Errorf("%s: created", name)
		}
	}
	if _, err := s.invoke(t.Context(), openNewBrowser, nil); err == nil {
		t.Error("answered the main page's command")
	}
	if got := s.grants.List(); len(got) != 0 || s.created != 0 || s.closed != 0 {
		t.Errorf("%+v, created %d, closed %d", got, s.created, s.closed)
	}
	if theme, err := s.invoke(t.Context(), "new_browser_theme", nil); err != nil || theme != "light" {
		t.Error(theme, err)
	}
	if _, err := s.invoke(t.Context(), "new_browser_close", nil); err != nil || s.closed != 1 || len(s.grants.List()) != 0 {
		t.Error("Cancel", err, s.closed)
	}
	// After refusals the user can still correct it, and a double click makes one browser.
	const good = `{"websites":["https://shop.example"],"term":"session"}`
	if err := s.create(t, good); err != nil {
		t.Error(err)
	}
	if err := s.create(t, good); err == nil || len(s.grants.List()) != 1 {
		t.Error("made two browsers", err)
	}
}
