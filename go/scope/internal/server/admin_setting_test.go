// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// TestAdminSettings: usage telemetry and update notices reach Pylon with the
// caller's token, and only Scope's own page can change them.
func TestAdminSettings(t *testing.T) {
	const own = "http://example.com" // the host of httptest's requests
	for _, path := range []string{"/api/admin/telemetry", "/api/admin/update-notices"} {
		t.Run(path, func(t *testing.T) {
			f, _, s := setup(t)
			var got []string
			pylon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				body, _ := io.ReadAll(r.Body)
				got = append(got, strings.Join([]string{r.Method, r.URL.RequestURI(), r.Header.Get("Authorization"),
					r.Header.Get("Cookie"), r.Header.Get("Content-Type"), string(body)}, "|"))
				w.Header().Set("Content-Type", "application/json")
				if r.Header.Get("Authorization") == "" {
					w.WriteHeader(http.StatusForbidden)
				}
				io.WriteString(w, `{"settings":{}}`)
			}))
			t.Cleanup(pylon.Close)
			if err := s.Store.UpsertFort(context.Background(), domain.Fort{Name: "one", Pylon: &pylon.URL}); err != nil {
				t.Fatal(err)
			}
			session := f.SignIn("admin")
			_, name, _ := strings.Cut(session, "=")
			const patch = `{"enabled":true}`
			for _, c := range []struct {
				name, method, path string
				header             []string
				status             int
				sent               string // what Pylon got; "" for nothing
			}{
				{"read", "GET", path, nil, 200, "GET|" + path + "|Bearer sf-" + name + "|||"},
				{"change", "PATCH", path, []string{"Origin", own, "Content-Type", "application/json; charset=utf-8"}, 200,
					"PATCH|" + path + "|Bearer sf-" + name + "||application/json|" + patch},
				{"another origin", "PATCH", path, []string{"Origin", "https://evil.example", "Content-Type", "application/json"}, 403, ""},
				{"the same site", "PATCH", path, []string{"Origin", own, "Sec-Fetch-Site", "same-site", "Content-Type", "application/json"}, 403, ""},
				{"no origin", "PATCH", path, []string{"Content-Type", "application/json"}, 403, ""},
				{"a form", "PATCH", path, []string{"Origin", own, "Content-Type", "text/plain"}, 415, ""},
				{"no type", "PATCH", path, []string{"Origin", own}, 415, ""},
				{"POST", "POST", path, []string{"Origin", own, "Content-Type", "application/json"}, 405, ""},
				{"PUT", "PUT", path, []string{"Origin", own, "Content-Type", "application/json"}, 405, ""},
				{"DELETE", "DELETE", path, []string{"Origin", own}, 405, ""},
				{"a path below", "GET", path + "/x", nil, 502, ""},
			} {
				got = nil
				h := cookie(session)
				for i := 0; i < len(c.header); i += 2 {
					h.Set(c.header[i], c.header[i+1])
				}
				w := ask(s, c.method, "/forts/one"+c.path, h, map[bool]string{true: patch}[c.method != "GET"])
				if w.Code != c.status || strings.Join(got, "\n") != c.sent {
					t.Errorf("%s: %d, Pylon got %q; want %d, %q", c.name, w.Code, got, c.status, c.sent)
				}
			}
			// Pylon refuses whoever isn't an operator, and that answer passes through.
			if w := ask(s, "GET", "/forts/one"+path, nil, ""); w.Code != 403 || w.Body.String() != `{"settings":{}}` {
				t.Errorf("signed out: %d %s", w.Code, w.Body)
			}
		})
	}
}
