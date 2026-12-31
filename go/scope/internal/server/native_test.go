// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"errors"
	"net/http"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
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
