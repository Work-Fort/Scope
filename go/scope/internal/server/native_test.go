// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"crypto/x509"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/proxy"
)

// redirecting is a service that sends every file request on to its storage.
type redirecting struct {
	Proxy
	to string
}

func (p redirecting) Do(context.Context, string, domain.ProxyTarget, http.Header, []byte) (*http.Response, *domain.ProxyError) {
	return &http.Response{StatusCode: 302, Header: http.Header{"Location": {p.to}}, Body: http.NoBody}, nil
}

// TestDownloadLinkFollowsTheFort: only a fort on plain http has files on plain http.
func TestDownloadLinkFollowsTheFort(t *testing.T) {
	_, _, s := setup(t)
	pylon := func(address string) domain.Fort { return domain.Fort{Pylon: &address} }
	old := func(address string) domain.Fort {
		return domain.Fort{Local: true, Services: []domain.ServiceConfig{{URL: address}}}
	}
	const secure, plain = "https://storage.example/f?sig=1", "http://192.168.1.20:9000/f?sig=1"
	link := func(f domain.Fort, path string) string {
		s.Lookup = func(context.Context, string) (domain.Fort, error) { return f, nil }
		got, err := s.DownloadLink(context.Background(), "/forts/one/api/sharkfin"+path)
		if (err == nil) != (got != "") {
			t.Errorf("%q with %v", got, err)
		}
		return got
	}
	for _, c := range []struct {
		name string
		fort domain.Fort
		http bool
	}{
		{"http", pylon("http://192.168.1.20"), true},
		{"http on this machine", pylon("http://127.0.0.1:8080"), true},
		{"http, stored without a Pylon", old("http://fort.lan"), true},
		{"https", pylon("https://fort.example"), false},
		{"https, stored without a Pylon", old("https://fort.example"), false},
		{"unknown address", domain.Fort{}, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			s.Lookup = func(_ context.Context, name string) (domain.Fort, error) {
				if name != "my fort" {
					return domain.Fort{}, errors.New("no such fort")
				}
				return c.fort, nil
			}
			if got := s.PlainHTTPFile(context.Background(), "/forts/my%20fort/api/sharkfin/f"); got != c.http {
				t.Errorf("its files on plain http: %v", got)
			}
			for _, path := range []string{"/forts/other/api/sharkfin/f", "/api/my%20fort/f", "http://elsewhere.example/forts/my%20fort/f", "", "%"} {
				if s.PlainHTTPFile(context.Background(), path) {
					t.Errorf("plain http for %q", path)
				}
			}
			s.Proxy = redirecting{to: secure}
			if got := link(c.fort, "/f"); got != secure {
				t.Errorf("https storage: %q", got)
			}
			s.Proxy = redirecting{to: plain}
			if got := link(c.fort, "/f"); (got == plain) != c.http || !c.http && got != "" {
				t.Errorf("http storage: %q", got)
			}
			// The service itself is on plain http here, whatever the fort is on.
			if got := link(c.fort, "/media/a/b?exp=1&sig=abc"); (got != "") != c.http {
				t.Errorf("signed media: %q", got)
			}
			for _, to := range []string{"file:///etc/passwd", "file://host/x", "javascript:alert(1)", "content://x/y", "ftp://host/x",
				"data:text/html,x", "http:///x", "http://user:pw@storage.example/x", "https://user:pw@storage.example/x"} {
				s.Proxy = redirecting{to: to}
				if got := link(c.fort, "/f"); got != "" {
					t.Errorf("%q gave %q", to, got)
				}
			}
		})
	}
}

// tokens are what the user has for the fort, one after the other.
type tokens struct {
	Auth
	have    []string
	refused []string
}

func (a *tokens) Token(context.Context, string, http.Header) string { return a.have[0] }
func (a *tokens) Refused(_, token string, _ http.Header) {
	a.refused = append(a.refused, token)
	if len(a.have) > 1 {
		a.have = a.have[1:]
	}
}

// over reaches a test server with TLS, the way internal/proxy does.
type over struct {
	Proxy
	client *http.Client
}

func (p over) Do(ctx context.Context, method string, t domain.ProxyTarget, h http.Header, _ []byte) (*http.Response, *domain.ProxyError) {
	r, err := http.NewRequestWithContext(ctx, method, t.Base+t.Path, nil)
	if err != nil {
		return nil, &domain.ProxyError{}
	}
	r.Header = h
	if t.Bearer != "" {
		r.Header.Set("Authorization", "Bearer "+t.Bearer)
	}
	resp, err := p.client.Transport.RoundTrip(r)
	if err != nil {
		return nil, &domain.ProxyError{}
	}
	return resp, nil
}

// TestAskPylon: the user's token goes to the fort only, also where the fort redirects.
func TestAskPylon(t *testing.T) {
	_, _, s := setup(t)
	elsewhere := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("the redirect was followed") }))
	defer elsewhere.Close()
	var seen []string
	mux := http.NewServeMux()
	mux.HandleFunc("/api/services", func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Header.Get("Authorization"))
		if seen[len(seen)-1] != "Bearer good" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Write([]byte("for the user"))
	})
	mux.HandleFunc("/api/discovery", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			t.Error("a token for what is public")
		}
		w.Write([]byte("for anyone"))
	})
	mux.Handle("/moved", http.RedirectHandler(elsewhere.URL, http.StatusTemporaryRedirect))
	fort := httptest.NewTLSServer(mux)
	defer fort.Close()
	s.Lookup = func(context.Context, string) (domain.Fort, error) { return domain.Fort{Pylon: &fort.URL}, nil }
	s.Proxy = over{client: fort.Client()}

	a := &tokens{have: []string{"old", "good"}}
	s.Auth = a
	got, err := s.AskPylon(t.Context(), "one", "/api/services", true)
	if err != nil || string(got.Body) != "for the user" || !slices.Equal(seen, []string{"Bearer old", "Bearer good"}) || !slices.Equal(a.refused, []string{"old"}) {
		t.Errorf("%q, %v, sent %q", got.Body, err, seen)
	}
	if !slices.ContainsFunc(got.Roots, func(c *x509.Certificate) bool { return c.Equal(fort.Certificate()) }) {
		t.Errorf("%d roots", len(got.Roots))
	}
	if got, err := s.AskPylon(t.Context(), "one", "/api/discovery", false); err != nil || string(got.Body) != "for anyone" {
		t.Errorf("%q, %v", got.Body, err)
	}
	if got, err := s.AskPylon(t.Context(), "one", "/moved", true); err == nil {
		t.Errorf("a redirect: %q", got.Body)
	}
	// Without a newer token it isn't tried again, and without any not at all.
	for _, token := range []string{"bad", ""} {
		seen, s.Auth = nil, &tokens{have: []string{token}}
		if _, err := s.AskPylon(t.Context(), "one", "/api/services", true); err == nil || len(seen) > 1 || token == "" && len(seen) > 0 {
			t.Errorf("with %q: %v, sent %q", token, err, seen)
		}
	}

	// The real one doesn't follow a redirect either.
	plain := httptest.NewServer(mux)
	defer plain.Close()
	s.Lookup = func(context.Context, string) (domain.Fort, error) { return domain.Fort{Pylon: &plain.URL}, nil }
	s.Proxy, s.Auth = proxy.New(proxy.DefaultLimits), &tokens{have: []string{"good"}}
	if _, err := s.AskPylon(t.Context(), "one", "/moved", true); err == nil {
		t.Error("the proxy followed a redirect")
	}
	if got, err := s.AskPylon(t.Context(), "one", "/api/services", true); err != nil || string(got.Body) != "for the user" || got.Roots != nil {
		t.Errorf("%q, %v, %d roots", got.Body, err, len(got.Roots))
	}
}
