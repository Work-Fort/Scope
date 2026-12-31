// SPDX-License-Identifier: Apache-2.0

package loopback

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"runtime"
	"slices"
	"strings"
	"testing"
)

const (
	preview   = "/forts/home/api/files/media/a/page.html?exp=1&sig=x"
	cspHeader = "Content-Security-Policy"
)

// serving is a page's server whose service answers everything with these policies.
func serving(t *testing.T, status int, policies ...string) client {
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, n := range []string{TokenHeader, BootHeader, "Cookie", "If-None-Match", "If-Modified-Since"} {
			if r.Header.Get(n) != "" {
				t.Errorf("%s reached the service", n)
			}
		}
		h := w.Header()
		for _, p := range policies {
			h.Add(cspHeader, p)
		}
		h.Set("Content-Type", "text/html")
		h.Set("X-Frame-Options", "ALLOWALL")
		h.Set("Etag", `"1"`)
		w.WriteHeader(status)
		io.WriteString(w, "<script>secret")
	})
	s, err := Start(next, func(context.Context, string, json.RawMessage) (any, error) { return nil, nil })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	_, port, _ := net.SplitHostPort(s.host)
	return client{t, s, "127.0.0.1:" + port}
}

// load is what an element or a link of the page sends.
func (c client) load(dest string, change ...string) map[string]string {
	return c.good(append([]string{TokenHeader, "", "Origin", "", "Sec-Fetch-Dest", dest, "If-None-Match", `"1"`, "If-Modified-Since", "x"}, change...)...)
}

func TestLoopbackAllowsSandboxedServiceIframePreview(t *testing.T) {
	if !strings.Contains(csp, "frame-src 'self'; frame-ancestors 'none'") || !strings.Contains(approvalCSP, "frame-src 'none'; frame-ancestors 'none'") {
		t.Error("only the main page may frame, only its own origin, and nobody may frame either page")
	}
	for name, policies := range map[string][]string{
		"static":             {"sandbox"},
		"interactive":        {"default-src 'none'; script-src 'unsafe-inline'; sandbox allow-scripts"},
		"any case":           {"default-src 'none';\tSandBox  allow-scripts"},
		"of two headers":     {"default-src 'none'", "sandbox allow-scripts"},
		"of a joined list":   {"default-src 'none', sandbox"},
		"a repeated ignored": {"sandbox; sandbox allow-same-origin"},
	} {
		t.Run(name, func(t *testing.T) {
			c := serving(t, 200, policies...)
			for _, method := range []string{"GET", "HEAD"} {
				resp := c.do(method, preview, "", c.load("iframe"))
				h := resp.Header
				if resp.StatusCode != 200 {
					t.Fatalf("%s: %d", method, resp.StatusCode)
				}
				if got, want := h.Values(cspHeader), append(slices.Clone(policies), "sandbox allow-scripts; frame-ancestors 'self'"); !slices.Equal(got, want) {
					t.Errorf("%s: policies %q, want %q", method, got, want)
				}
				for k, want := range map[string]string{"X-Frame-Options": "SAMEORIGIN", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Vary": "Sec-Fetch-Dest"} {
					if got := h.Values(k); len(got) != 1 || got[0] != want {
						t.Errorf("%s: %s %q, want %q", method, k, got, want)
					}
				}
				if body, _ := io.ReadAll(resp.Body); method == "GET" && string(body) != "<script>secret" {
					t.Errorf("body %q", body)
				}
			}

			// A page of its own keeps the service's policy too, and runs no script.
			resp := c.do("GET", preview, "", c.load("document"))
			if got, want := resp.Header.Values(cspHeader), append(slices.Clone(policies), "sandbox; frame-ancestors 'none'"); resp.StatusCode != 200 || !slices.Equal(got, want) {
				t.Errorf("document: %d, policies %q, want %q", resp.StatusCode, got, want)
			}
			if resp.Header.Get("X-Frame-Options") != "DENY" || resp.Header.Get("Cross-Origin-Opener-Policy") != "" {
				t.Errorf("document: %v", resp.Header)
			}
		})
	}
}

func TestLoopbackRefusesUnsandboxedOrSameOriginIframePreview(t *testing.T) {
	c := serving(t, 200, "sandbox")
	if got := c.do("GET", preview, "", c.load("iframe")); got.StatusCode != 200 {
		t.Fatalf("control: %d", got.StatusCode)
	}
	for _, path := range []string{
		"/", "/index.html", "/assets/a.js", invokePath, "/api/session", "/forts/home/files", "/media/a?exp=1&sig=x",
		"/forts/home/api/session?exp=1&sig=x", "/forts/home/api/files/v1/messages?exp=1&sig=x",
		"/forts/home/api/shared-ui/media/a?exp=1&sig=x", "/forts/home/api/files/media/a", "/forts/home/api/files/media/a?exp=1",
		"/forts/home/api/files/media/%2e%2e/v1/messages?exp=1&sig=x", "/forts/home/ws/files/media/a?exp=1&sig=x",
	} {
		if got := c.do("GET", path, "", c.load("iframe")); got.StatusCode != 403 || got.Header.Get("X-Frame-Options") != "DENY" {
			t.Errorf("a frame of %s: %d", path, got.StatusCode)
		}
	}
	for name, x := range map[string]struct {
		method string
		header map[string]string
		want   int
	}{
		"from another site":    {"GET", c.load("iframe", "Sec-Fetch-Site", "cross-site"), 403},
		"from the same site":   {"GET", c.load("iframe", "Sec-Fetch-Site", "same-site"), 403},
		"by the user":          {"GET", c.load("iframe", "Sec-Fetch-Site", "none"), 403},
		"from a sandbox":       {"GET", c.load("iframe", "Origin", "null"), 403},
		"without the cookie":   {"GET", c.load("iframe", "Cookie", ""), 401},
		"a form":               {"POST", c.load("iframe", "Origin", c.s.origin), 403},
		"an object":            {"GET", c.load("object"), 403},
		"an old kind of frame": {"GET", c.load("frame"), 403},
	} {
		if got := c.do(x.method, preview, "", x.header); got.StatusCode != x.want {
			t.Errorf("%s: %d, want %d", name, got.StatusCode, x.want)
		}
	}
	review := approval(t)
	if got := review.do("GET", preview, "", review.load("iframe")); got.StatusCode != 403 {
		t.Errorf("a frame of the approval page: %d", got.StatusCode)
	}

	for name, policies := range map[string][]string{
		"no policy":               nil,
		"no sandbox":              {"default-src 'none'"},
		"a look-alike":            {"default-src 'none'; x-sandbox; sandboxed allow-scripts; report-uri /sandbox"},
		"another kind of space":   {"sandbox\u00a0allow-scripts"},
		"same origin":             {"sandbox allow-scripts allow-same-origin"},
		"same origin, any case":   {"SANDBOX Allow-Same-Origin"},
		"same origin in a second": {"sandbox", "sandbox allow-same-origin"},
		"same origin in a list":   {"sandbox, default-src 'none'; sandbox allow-same-origin"},
	} {
		t.Run(name, func(t *testing.T) {
			for status, want := range map[int]int{200: 502, 302: 502, 403: 403} {
				c := serving(t, status, policies...)
				got := c.do("GET", preview, "", c.load("iframe"))
				body, _ := io.ReadAll(got.Body)
				if got.StatusCode != want || strings.Contains(string(body), "secret") || got.Header.Get("X-Frame-Options") != "DENY" ||
					got.Header.Get("Etag") != "" || !strings.HasPrefix(got.Header.Get("Content-Type"), "text/plain") ||
					!slices.Equal(got.Header.Values(cspHeader), []string{policy(runtime.GOOS, csp)}) {
					t.Errorf("a service's %d: %d %q %v", status, got.StatusCode, body, got.Header)
				}
				// A page of its own has no origin and no scripts, whatever the service says.
				doc := c.do("GET", preview, "", c.load("document")).Header.Values(cspHeader)
				if !slices.Equal(doc, []string{policy(runtime.GOOS, csp), "sandbox; frame-ancestors 'none'"}) {
					t.Errorf("document: %q", doc)
				}
			}
		})
	}
}
