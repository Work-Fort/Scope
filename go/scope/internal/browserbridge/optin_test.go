// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

const reportText = "quote report"

// lastProfile is the profile of the browser that a test started last, by its name.
var lastProfile sync.Map

func profileOf(t *testing.T) string {
	t.Helper()
	profile, ok := lastProfile.Load(t.Name())
	if !ok {
		t.Fatal("no browser was started")
	}
	return profile.(string)
}

// optInSites are two websites; the first has links to a file and to the other.
func optInSites(t *testing.T) (first, second string) {
	t.Helper()
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<!doctype html><title>Other</title><body>the other website <input type="file" name="f" aria-label="File"></body>`)
	}))
	t.Cleanup(other.Close)
	main := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if name, ok := strings.CutPrefix(r.URL.Path, "/files/"); ok {
			w.Header().Set("Content-Type", "application/octet-stream")
			w.Header().Set("Content-Disposition", `attachment; filename="`+name+`"`)
			fmt.Fprint(w, reportText)
			return
		}
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, `<!doctype html><title>First</title><body>the first website
			<a href="/files/clicked.txt" aria-label="Report">Report</a>
			<a href="%[1]s/" aria-label="Link">Link</a>
			<a href="%[1]s/" target="_blank" aria-label="Popup">Popup</a></body>`, other.URL)
	}))
	t.Cleanup(main.Close)
	return main.URL, other.URL
}

// optInBrowsers runs check with the mock, and with a real browser if there is one.
func optInBrowsers(t *testing.T, check func(t *testing.T, b bench)) {
	for name, launch := range browsers {
		t.Run(name, func(t *testing.T) {
			check(t, bench{t: t, file: GrantFile{filepath.Join(t.TempDir(), "grants.json")}, launch: func(t *testing.T, o *Options) {
				launch(t, o)
				start := o.launch
				if start == nil {
					start = o.Launcher.Launch
				}
				o.launch = func(ctx context.Context) (*Browser, error) {
					browser, err := start(ctx)
					if err == nil {
						lastProfile.Store(t.Name(), browser.Profile)
					}
					return browser, err
				}
			}})
		})
	}
}

func createGrant(t *testing.T, m *Manager, n NewGrant) string {
	t.Helper()
	g, err := m.Grants.Create(t.Context(), n)
	if err != nil {
		t.Fatal(err)
	}
	return g.ID
}

func TestDefaultGrantEnforcesOriginsAndDeniesDownloads(t *testing.T) {
	if _, err := (&Grants{storage: &memory{}, now: time.Now, grants: map[string]Grant{}}).Create(t.Context(), NewGrant{}); err == nil {
		t.Error("made a grant without a website that doesn't allow every one")
	}
	optInBrowsers(t, func(t *testing.T, b bench) {
		first, second := optInSites(t)
		m := b.manager()
		_, u := b.attach(m, createGrant(t, m, NewGrant{Origins: []string{first}}))
		u.sees("the first website")
		u.goTo(second+"/", CodeOriginApprovalRequired)
		u.do(click(u.ref("Popup")), CodePopupBlocked)
		u.goTo(first+"/files/typed.txt", CodeInvalidRequest)
		u.do(click(u.ref("Report")), 0)
		u.sees("the first website")
		time.Sleep(300 * time.Millisecond) // a file would be there by now
		_ = filepath.WalkDir(profileOf(t), func(path string, _ os.DirEntry, _ error) error {
			if name := filepath.Base(path); strings.HasPrefix(name, "clicked") || strings.HasPrefix(name, "typed") {
				t.Error("downloaded", path)
			}
			return nil
		})
	})
}

func TestAllowAnyOriginOpensEveryWebsite(t *testing.T) {
	optInBrowsers(t, func(t *testing.T, b bench) {
		first, second := optInSites(t)
		m := b.manager()
		grant := createGrant(t, m, NewGrant{AllowAnyOrigin: true})
		s, u := b.attach(m, grant) // on an empty page
		if u.Hello.TargetOrigin != "" {
			t.Errorf("hello: %+v", u.Hello)
		}
		u.goTo(first+"/", 0)
		u.do(click(u.ref("Link")), 0)
		u.sees("the other website")
		u.goTo(first+"/", 0)
		u.do(click(u.ref("Popup")), 0)
		u.sees("the other website") // in the same tab
		if held, ok := s.Blocked(); ok {
			t.Errorf("the owner is asked about %+v", held)
		}
		for _, address := range []string{"file:///etc/passwd", "chrome://version", "javascript:alert(1)", "data:text/html,x", "about:blank",
			strings.Replace(second, "://", "://user:pw@", 1)} {
			u.goTo(address, CodeInvalidRequest)
		}
		// A file still goes only where the owner said.
		path, _ := gerber(b)
		u.do(upload(u.ref("File"), b.register(m, grant, path, first)), CodeFileOriginMismatch)
	})
}

func TestAllowAnyOriginRefusesOtherSchemes(t *testing.T) {
	g, err := OpenGrants(t.Context(), &memory{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	grant, err := g.Create(t.Context(), NewGrant{AllowAnyOrigin: true})
	if err != nil {
		t.Fatal(err)
	}
	for origin, want := range map[string]bool{
		"https://any.example": true, "http://any.example:8080": true,
		"": false, "null": false, "file://": false, "chrome://version": false, "chrome-error://chromewebdata": false, "javascript:alert(1)": false,
	} {
		if g.allowsOrigin(grant.ID, origin) != want || g.allowsPopup(grant.ID, origin) != want {
			t.Errorf("%q: want %v", origin, want)
		}
	}
}

func TestAllowDownloadsSavesInTheIsolatedProfile(t *testing.T) {
	optInBrowsers(t, func(t *testing.T, b bench) {
		first, second := optInSites(t)
		m := b.manager()
		grant := createGrant(t, m, NewGrant{Origins: []string{first}, AllowDownloads: true})
		_, u := b.attach(m, grant)
		dir := filepath.Join(profileOf(t), "Downloads")
		if st, err := os.Stat(dir); err != nil || st.Mode().Perm() != 0o700 {
			t.Errorf("%v, %v; want 0700", st, err)
		}
		u.do(click(u.ref("Report")), 0)
		u.goTo(first+"/files/typed.txt", 0)
		u.sees("the first website") // the tab stayed
		for _, name := range []string{"clicked.txt", "typed.txt"} {
			var got []byte
			for end := time.Now().Add(patience); string(got) != reportText && time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
				got, _ = os.ReadFile(filepath.Join(dir, name))
			}
			if string(got) != reportText {
				t.Errorf("%s has %q", name, got)
			}
		}
		u.goTo(second+"/", CodeOriginApprovalRequired) // each opt-in is on its own
	})
}

func TestStandingOptInsPersistAndRevoke(t *testing.T) {
	optInBrowsers(t, func(t *testing.T, b bench) {
		first, _ := optInSites(t)
		m := b.manager()
		plain := createGrant(t, m, NewGrant{Origins: []string{first}, Control: UntilRevoked()})
		open := createGrant(t, m, NewGrant{Control: UntilRevoked(), AllowAnyOrigin: true, AllowDownloads: true})
		saved, err := os.ReadFile(b.file.Path)
		if err != nil || strings.Count(string(saved), "allow_any_origin") != 1 || strings.Count(string(saved), "allow_downloads") != 1 {
			t.Errorf("%s, %v", saved, err)
		}
		m.Close()

		m = b.manager()
		if g, err := m.Grants.Get(plain); err != nil || g.AllowAnyOrigin || g.AllowDownloads {
			t.Errorf("the default became %+v, %v", g, err)
		}
		if g, err := m.Grants.Get(open); err != nil || !g.AllowAnyOrigin || !g.AllowDownloads || len(g.Origins) != 0 {
			t.Errorf("the opt-ins became %+v, %v", g, err)
		}
		s, u := b.attach(m, open)
		profile := profileOf(t)
		u.goTo(first+"/", 0)
		if err := m.Revoke(t.Context(), open); err != nil {
			t.Fatal(err)
		}
		within(t, "the session", s.Done())
		u.ends(CodeCancelled)
		if m.Grants.allowsOrigin(open, first) {
			t.Error("a revoked grant still allows websites")
		}
		m.Close()
		if strings.HasSuffix(t.Name(), "chrome") {
			if _, err := os.Stat(profile); !errors.Is(err, os.ErrNotExist) {
				t.Error("the downloads outlived the browser:", err)
			}
		}
		left := b.manager().Grants.List()
		if !slices.ContainsFunc(left, func(g Grant) bool { return g.ID == plain }) || len(left) != 1 {
			t.Errorf("after Revoke: %+v", left)
		}
	})
}
