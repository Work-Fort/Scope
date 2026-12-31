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

// TestCatalogSources: the fort's app sources are Pylon's, asked for with the
// caller's token; only Scope's own page can change them, and Pylon's refusal of
// whoever isn't a super admin passes through.
func TestCatalogSources(t *testing.T) {
	const own, list, admin = "http://example.com", "/api/catalog-sources", "/api/admin/catalog-sources"
	f, _, s := setup(t)
	var got []string
	status := 200
	pylon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		got = append(got, strings.Join([]string{r.Method, r.URL.RequestURI(), r.Header.Get("Authorization"),
			r.Header.Get("Cookie"), r.Header.Get("Content-Type"), string(body)}, "|"))
		w.WriteHeader(status)
		io.WriteString(w, `{"catalog_sources":[]}`)
	}))
	t.Cleanup(pylon.Close)
	if err := s.Store.UpsertFort(context.Background(), domain.Fort{Name: "one", Pylon: &pylon.URL}); err != nil {
		t.Fatal(err)
	}
	session := f.SignIn("admin")
	_, name, _ := strings.Cut(session, "=")
	const body = `{"name":"Company"}`
	json := []string{"Origin", own, "Content-Type", "application/json"}
	for _, c := range []struct {
		method, path string
		header       []string
		status       int
		sent         string // what Pylon got after the token; "" for nothing
	}{
		{"GET", list, nil, 200, "||"},
		{"POST", list, json, 405, ""},
		{"GET", admin, nil, 200, "||"},
		{"POST", admin, json, 200, "|application/json|" + body},
		{"GET", admin + "/workfort-official", nil, 200, "||"},
		{"PATCH", admin + "/src_1", json, 200, "|application/json|" + body},
		{"DELETE", admin + "/src_1", []string{"Origin", own}, 200, "||"},
		{"DELETE", admin, []string{"Origin", own}, 405, ""},
		{"PUT", admin + "/src_1", json, 405, ""},
		{"POST", admin + "/src_1", json, 405, ""},
		{"POST", admin, []string{"Origin", "https://evil.example", "Content-Type", "application/json"}, 403, ""},
		{"POST", admin, []string{"Content-Type", "application/json"}, 403, ""},
		{"POST", admin, []string{"Origin", own, "Content-Type", "text/plain"}, 415, ""},
		{"DELETE", admin + "/src_1", []string{"Origin", "https://evil.example"}, 403, ""},
		{"DELETE", admin + "/src_1", nil, 403, ""},
		{"GET", admin + "/a.b", nil, 400, ""},
		{"GET", admin + "/a/b", nil, 400, ""},
	} {
		got = nil
		h := cookie(session)
		for i := 0; i < len(c.header); i += 2 {
			h.Set(c.header[i], c.header[i+1])
		}
		sent := c.sent
		if sent != "" {
			sent = c.method + "|" + c.path + "|Bearer sf-" + name + "|" + sent
		}
		payload := map[bool]string{true: body}[c.method != "GET" && c.method != "DELETE"]
		w := ask(s, c.method, "/forts/one"+c.path, h, payload)
		if w.Code != c.status || strings.Join(got, "\n") != sent {
			t.Errorf("%s %s %v: %d, Pylon got %q; want %d, %q", c.method, c.path, c.header, w.Code, got, c.status, sent)
		}
	}
	for _, status = range []int{403, 404} {
		if w := ask(s, "GET", "/forts/one"+list, cookie(session), ""); w.Code != status {
			t.Errorf("Pylon's %d arrives as %d", status, w.Code)
		}
	}
}
