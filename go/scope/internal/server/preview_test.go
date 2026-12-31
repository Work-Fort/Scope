// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/loopback"
	"github.com/Work-Fort/Scope/go/scope/internal/passport"
	"github.com/Work-Fort/Scope/go/scope/internal/store"
	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
)

// signedIn is an app's sign-in: its requests have no cookie, and the user's token anyway.
type signedIn struct{ *CookieAuth }

func (signedIn) Token(context.Context, string, http.Header) string { return "sf-alice" }
func (signedIn) ServiceToken(context.Context, string, domain.TrackedService, http.Header) string {
	return "sf-alice"
}

// TestSignedMediaPreviewThroughScope: a service's sandboxed file in a frame of the page and
// as a page of its own, through the web server and the apps' listener, from a fort on this
// machine and from one elsewhere.
func TestSignedMediaPreviewThroughScope(t *testing.T) {
	for _, fort := range []string{"embedded", "connected"} {
		for _, shell := range []string{"web", "native"} {
			t.Run(fort+" fort, "+shell, func(t *testing.T) {
				f := testfort.New(t)
				if fort == "connected" {
					f.Elsewhere(t)
				}
				ctx := context.Background()
				db, err := store.Open(ctx, ":memory:")
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { db.Close() })
				if err := db.UpsertFort(ctx, domain.Fort{Name: "one", Pylon: &f.URL, Local: fort == "embedded", Embedded: fort == "embedded"}); err != nil {
					t.Fatal(err)
				}
				cookies := NewCookieAuth("one", f.URL+"/passport", passport.New())
				o := Options{Ports: testPorts, Store: db, Auth: cookies, Fort: "one", Web: fstest.MapFS{"index.html": {Data: []byte("shell")}}}
				own := f.SignIn("alice")
				var send func(path string, h http.Header) *http.Response
				if shell == "web" {
					s := New(o)
					s.refresh(ctx, "one", "")
					front := httptest.NewServer(s)
					t.Cleanup(front.Close)
					send = sender(t, front.URL, "", own)
				} else {
					o.App, o.Auth = true, signedIn{cookies}
					s := New(o)
					s.refresh(ctx, "one", "")
					page, err := loopback.Start(s, func(context.Context, string, json.RawMessage) (any, error) { return nil, nil })
					if err != nil {
						t.Fatal(err)
					}
					t.Cleanup(func() { page.Close() })
					b := page.Bootstrap()
					host := strings.TrimPrefix(b.Origin, "http://")
					at := "http://127.0.0.1" + host[strings.LastIndex(host, ":"):]
					open := sender(t, at, host, "")("/", http.Header{loopback.BootHeader: {b.Boot}, "Sec-Fetch-Site": {"none"}, "Sec-Fetch-Dest": {"document"}})
					own, _, _ = strings.Cut(open.Header.Get("Set-Cookie"), ";")
					send = sender(t, at, host, own)
				}

				// Else no credentials on signed media would prove nothing.
				send("/forts/one/api/sharkfin/api/v1/files", http.Header{"Sec-Fetch-Site": {"same-origin"}, "Sec-Fetch-Dest": {"image"}})
				if got := f.Take(); len(got) != 1 || got[0].Bearer != "sf-alice" {
					t.Fatalf("control: %+v", got)
				}

				for _, x := range []struct{ dest, query, service, ceiling string }{
					{"iframe", "", "sandbox", "sandbox allow-scripts; frame-ancestors 'self'"},
					{"iframe", "&interactive=1", "sandbox allow-scripts", "sandbox allow-scripts; frame-ancestors 'self'"},
					{"document", "", "sandbox", "sandbox; frame-ancestors 'none'"},
					{"document", "&interactive=1", "sandbox", "sandbox; frame-ancestors 'none'"},
				} {
					resp := send("/forts/one/api/sharkfin/media/a/page.html?exp=1&sig=x"+x.query, http.Header{"Sec-Fetch-Site": {"same-origin"},
						"Sec-Fetch-Dest": {x.dest}, "Sec-Fetch-Mode": {"navigate"}, "Sec-Ch-Ua": {"x"}, "Authorization": {"Bearer mine"}})
					body, _ := io.ReadAll(resp.Body)
					want := []string{x.service + "; default-src 'none'"}
					if shell == "native" {
						want = append(want, x.ceiling)
					}
					if got := resp.Header.Values("Content-Security-Policy"); resp.StatusCode != 200 || string(body) != "<p>preview" || !slices.Equal(got, want) {
						t.Errorf("%s%s: %d %q, policies %q, want %q", x.dest, x.query, resp.StatusCode, body, got, want)
					}
					seen := f.TakeMedia()
					if len(seen) != 1 {
						t.Fatalf("%s%s: the service saw %+v", x.dest, x.query, seen)
					}
					if s := seen[0]; s.Bearer+s.Cookie != "" || len(s.Fetch) != 1 || s.Fetch["Sec-Fetch-Dest"] != x.dest || s.Path != "/sf/media/a/page.html?exp=1&sig=x"+x.query {
						t.Errorf("%s%s: the service saw %+v", x.dest, x.query, s)
					}
				}
			})
		}
	}
}

// sender sends GETs as a browser with cookie does.
func sender(t *testing.T, base, host, cookie string) func(string, http.Header) *http.Response {
	return func(path string, h http.Header) *http.Response {
		t.Helper()
		r, _ := http.NewRequest("GET", base+path, nil)
		r.Header, r.Host = h, host
		if cookie != "" {
			h.Set("Cookie", cookie)
		}
		resp, err := http.DefaultTransport.RoundTrip(r)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { resp.Body.Close() })
		return resp
	}
}
