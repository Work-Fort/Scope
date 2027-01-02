// SPDX-License-Identifier: Apache-2.0

package update

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

func TestVersions(t *testing.T) {
	for raw, want := range map[string]string{
		"v1.2.3": "1.2.3", " 1.2.3 ": "1.2.3", "V0.45.0": "0.45.0", "v0.45.0-3-gabc1234": "0.45.0",
		"v0.45.0-3-gabc1234-dirty": "0.45.0", "v0.45.0-dirty": "0.45.0", "1.0.0-rc.1": "1.0.0 rc.1",
		"1.0.0+build.5": "1.0.0", "dev": "", "abc1234": "", "": "", "1.2": "", "01.2.3": "", "1.2.3-01": "",
		"1.2.3-": "", "99999999999999999999.0.0": "", "vv1.2.3": "",
	} {
		v, ok := parseVersion(raw)
		got := ""
		if ok {
			got = strings.TrimSpace(fmt.Sprintf("%d.%d.%d %s", v.numbers[0], v.numbers[1], v.numbers[2], v.pre))
		}
		if got != want {
			t.Errorf("%q: %q, want %q", raw, got, want)
		}
	}
	for _, c := range []struct {
		latest, current string
		want            bool
	}{
		{"v1.0.0", "v0.99.99", true}, {"v0.46.0", "v0.45.9", true}, {"0.45.1", "v0.45.0", true}, {"v0.45.1", "0.45.0", true},
		{"v0.45.0", "v0.45.0", false}, {"v0.44.9", "v0.45.0", false}, {"v0.45.0", "v1.0.0", false},
		{"v0.46.0-rc.1", "v0.45.0", false}, {"v0.46.0", "v0.46.0-rc.1", true}, // a prerelease sees its release
		{"v0.45.0", "v0.45.0-3-gabc1234", false}, // commits past a tag
		{"v0.46.0", "dev", false}, {"nightly", "v0.45.0", false},
	} {
		if isNewer(c.latest, c.current) != c.want {
			t.Errorf("%+v", c)
		}
	}
}

func scope(tag string) release {
	r := release{Tag: &tag, Page: "https://github.com/Work-Fort/Scope/releases/tag/" + tag}
	for _, n := range []string{"workfort-desktop-macos-arm64.dmg", "workfort-desktop-macos-x64.dmg", "workfort-desktop-windows-x64.msi",
		"workfort-desktop-windows-x64-setup.exe", "scope-server-linux-amd64"} {
		r.Assets = append(r.Assets, asset{n, "https://example.invalid/" + n})
	}
	return r
}

func TestReleases(t *testing.T) {
	draft, pre := scope("v0.46.0"), scope("v0.46.0")
	draft.Draft, pre.Prerelease = true, true
	for _, r := range []release{draft, pre, scope("v0.46.0-beta.2"), scope("nightly"), {}} {
		if l := latestOf(r, "linux", "amd64"); l != nil {
			t.Errorf("%+v was offered", l)
		}
	}
	l := latestOf(scope("0.46.0"), "linux", "amd64")
	if l.Version != "v0.46.0" || l.DownloadURL != l.ReleaseURL || l.AssetName != nil {
		t.Errorf("%+v", l)
	}
}

// github answers without a network.
type github struct {
	status int
	header http.Header
	body   string
	err    error
	asked  []time.Time
	last   *http.Request
}

func (g *github) RoundTrip(r *http.Request) (*http.Response, error) {
	g.asked, g.last = append(g.asked, time.Now()), r
	if g.err != nil {
		return nil, g.err
	}
	return &http.Response{StatusCode: g.status, Header: g.header, Body: io.NopCloser(strings.NewReader(g.body)), Request: r}, nil
}

const newer = `{"tag_name":"v0.46.0","html_url":"https://github.com/x","draft":false,"prerelease":false,"assets":[]}`

type rig struct {
	*Updater
	events, entries []string
	quits           int
	visible         bool
}

func newRig(dir string, g *github, l *Launch) *rig {
	r := &rig{}
	r.Updater = New(Options{ConfigDir: dir, Version: "v0.45.0", Launch: l, Client: &http.Client{Transport: g},
		OSRelease: filepath.Join(dir, "no-os-release"), // not this machine's
		Emit: func(event string, detail any) {
			if s, ok := detail.(State); ok {
				detail = s.Checking
			}
			r.events = append(r.events, fmt.Sprint(event, " ", detail))
		},
		UpdateEntry:  func(v string) { r.entries = append(r.entries, "update "+v) },
		RestartEntry: func(on bool) { r.entries = append(r.entries, fmt.Sprint("restart ", on)) },
		Visible:      func() bool { return r.visible },
		Quit:         func() { r.quits++ }})
	return r
}

func (r *rig) call(t *testing.T, command, args string) State {
	t.Helper()
	v, err := r.Invoke(t.Context(), command, json.RawMessage(args))
	if err != nil {
		t.Fatal(err)
	}
	return v.(State)
}

func TestACheckFindsAnUpdateAndItsDismissalStays(t *testing.T) {
	dir := t.TempDir()
	g := &github{status: 200, body: newer}
	r := newRig(dir, g, &Launch{})
	s := r.call(t, "check_for_app_update", "")
	if !s.UpdateAvailable || s.Dismissed || s.Latest.Version != "v0.46.0" || s.LastCheckedAt == nil || s.LastError != nil {
		t.Fatalf("%+v", s)
	}
	if g.last.URL.String() != ReleasesURL || g.last.UserAgent() != "WorkFort-Desktop/v0.45.0" {
		t.Error(g.last.URL, g.last.UserAgent())
	}
	if want := []string{updateEvent + " true", updateEvent + " false"}; !slices.Equal(r.events, want) {
		t.Errorf("%q", r.events)
	}
	if want := []string{"update ", "update v0.46.0"}; !slices.Equal(r.entries, want) {
		t.Errorf("%q", r.entries)
	}
	if s = r.call(t, "dismiss_app_update", `{"version":null}`); !s.Dismissed || !s.UpdateAvailable {
		t.Errorf("%+v", s)
	}
	data, _ := os.ReadFile(filepath.Join(dir, stateFile))
	if want := fmt.Sprintf("{\n  \"dismissed_version\": \"v0.46.0\",\n  \"last_checked_at\": %d\n}", *s.LastCheckedAt); string(data) != want {
		t.Errorf("%s", data)
	}
	// After a restart, until a newer release.
	r = newRig(dir, g, &Launch{})
	if s = r.call(t, "check_for_app_update", ""); !s.Dismissed {
		t.Errorf("%+v", s)
	}
	g.body = strings.Replace(newer, "0.46.0", "0.46.1", 1)
	if s = r.call(t, "check_for_app_update", ""); s.Dismissed || !s.UpdateAvailable {
		t.Errorf("%+v", s)
	}
}

func TestWhatThePageReads(t *testing.T) {
	r := newRig(t.TempDir(), &github{status: 200, body: newer}, &Launch{})
	data, _ := json.Marshal(r.call(t, "get_app_update_state", ""))
	want := `{"current_version":"v0.45.0","platform":"linux","latest":null,"update_available":false,"update_command":null,"dismissed":false,` +
		`"dismissed_version":null,"checking":false,"last_checked_at":null,"last_error":null}`
	if got := strings.Replace(string(data), `"`+Platform()+`"`, `"linux"`, 1); got != want {
		t.Errorf("%s", got)
	}
	data, _ = json.Marshal(r.call(t, "check_for_app_update", "").Latest)
	if want = `{"version":"v0.46.0","release_url":"https://github.com/x","download_url":"https://github.com/x","asset_name":null}`; string(data) != want {
		t.Errorf("%s", data)
	}
}

func TestLocalBuildsSeeNoUpdate(t *testing.T) {
	for _, v := range []string{"dev", placeholder, "0.46.0", ""} {
		r := newRig(t.TempDir(), &github{status: 200, body: newer}, &Launch{})
		r.o.Version = v
		if s := r.call(t, "check_for_app_update", ""); s.UpdateAvailable || s.Latest == nil {
			t.Errorf("%q: %+v", v, s)
		}
	}
}

func TestFailuresAreQuietAndKeepTheLastRelease(t *testing.T) {
	g := &github{status: 200, body: newer}
	dir := t.TempDir()
	r := newRig(dir, g, &Launch{})
	before := r.call(t, "check_for_app_update", "")
	zero := http.Header{"X-Ratelimit-Remaining": {"0"}}
	for _, c := range []struct {
		github
		want string
	}{
		{github{err: errors.New("no route")}, offline},
		{github{status: 403, header: zero}, rateLimited}, {github{status: 429}, rateLimited},
		{github{status: 403, header: http.Header{"X-Ratelimit-Remaining": {"12"}}}, unavailable},
		{github{status: 403}, unavailable}, {github{status: 404}, unavailable}, {github{status: 502}, unavailable},
		{github{status: 200, body: "<html>"}, unavailable}, {github{status: 200, body: "{}"}, unavailable},
		{github{status: 200, body: newer + strings.Repeat(" ", maxRelease)}, unavailable},
	} {
		*g = c.github
		s := r.call(t, "check_for_app_update", "")
		if s.LastError == nil || *s.LastError != c.want || !s.UpdateAvailable || s.Checking || !reflect.DeepEqual(s.LastCheckedAt, before.LastCheckedAt) {
			t.Errorf("%d %.20s: %+v", c.status, c.body, s)
		}
	}
}

// Only a check that worked says that there is nothing newer.
func TestCurrency(t *testing.T) {
	dir, g := t.TempDir(), &github{status: 200, body: newer}
	r, told := newRig(dir, g, &Launch{}), 0
	r.o.Checked = func() { told++ }
	want := func(what string, c domain.Currency, checked bool) {
		t.Helper()
		if got, at := r.Currency(); got != c || at.IsZero() == checked {
			t.Errorf("%s: %v at %v", what, got, at)
		}
	}
	want("before the first check", domain.CurrencyUnknown, false)
	r.call(t, "check_for_app_update", "")
	want("a newer one", domain.UpdateAvailable, true)
	g.err = errors.New("no route")
	r.call(t, "check_for_app_update", "")
	want("after a check that failed", domain.CurrencyUnknown, true)
	g.err, g.body = nil, strings.Replace(newer, "0.46.0", "0.45.0", 1)
	r.call(t, "check_for_app_update", "")
	want("the newest", domain.UpToDate, true)
	if told != 3 {
		t.Errorf("told of %d checks", told)
	}
	r = newRig(dir, g, &Launch{})
	want("after a restart", domain.CurrencyUnknown, true)
	g.body = `{"tag_name":"nightly"}`
	r.call(t, "check_for_app_update", "")
	want("no release", domain.CurrencyUnknown, true)
	r.o.Version = "dev"
	g.body = newer
	r.call(t, "check_for_app_update", "")
	want("a local build", domain.CurrencyUnknown, true)
}

func TestDismissWithoutARelease(t *testing.T) {
	dir := t.TempDir()
	os.WriteFile(filepath.Join(dir, stateFile), []byte("not json"), 0o600)
	r := newRig(dir, &github{}, &Launch{})
	for _, args := range []string{"", `{"version":"nightly"}`, `{"version":1}`} {
		if _, err := r.Invoke(t.Context(), "dismiss_app_update", json.RawMessage(args)); err == nil {
			t.Errorf("%q was taken", args)
		}
	}
	if s := r.call(t, "dismiss_app_update", `{"version":"0.46.0"}`); s.DismissedVersion == nil || *s.DismissedVersion != "v0.46.0" {
		t.Errorf("%+v", s)
	}
}

func TestChecksRunAfterTheStartAndEverySixHours(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := &github{status: 200, body: newer}
		r := newRig(t.TempDir(), g, &Launch{})
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan struct{})
		start := time.Now()
		go func() { r.Run(ctx); close(done) }()
		time.Sleep(13 * time.Hour)
		cancel()
		<-done
		var after []time.Duration
		for _, at := range g.asked {
			after = append(after, at.Sub(start))
		}
		if want := []time.Duration{startupDelay, startupDelay + checkInterval, startupDelay + 2*checkInterval}; !slices.Equal(after, want) {
			t.Error(after)
		}
	})
}
