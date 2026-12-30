// SPDX-License-Identifier: Apache-2.0

package blackbox

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"strings"
	"testing"

	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
)

// TestBrowserSignIn goes through a sign-in with OpenID Connect as a browser does, by
// following the redirects from the provider back to the page.
func TestBrowserSignIn(t *testing.T) {
	t.Run("provider on https", func(t *testing.T) {
		f := testfort.New(t)
		f.Secure(t)
		browserSignIn(t, f, f.Provider.Client().Transport)
	})
	t.Run("provider on http", func(t *testing.T) { browserSignIn(t, testfort.New(t), http.DefaultTransport) })
	t.Run("fort on http elsewhere", func(t *testing.T) {
		f := testfort.New(t)
		f.Elsewhere(t)
		browserSignIn(t, f, http.DefaultTransport)
	})
}

func browserSignIn(t *testing.T, f *testfort.Fort, transport http.RoundTripper) {
	i := start(t, fmt.Sprintf("  one:\n    local: false\n    pylon: %s\n", f.URL))
	origin := "http://" + i.addr
	jar, _ := cookiejar.New(nil)
	c := &http.Client{Jar: jar, Transport: transport}
	do := func(method, path, body string) (int, string, string) {
		t.Helper()
		r, _ := http.NewRequest(method, origin+path, strings.NewReader(body))
		if method == http.MethodPost {
			r.Header = http.Header{"Origin": {origin}, "Content-Type": {"application/json"}}
		}
		resp, err := c.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b), resp.Request.URL.String()
	}
	if _, got, _ := do("GET", "/forts/one/api/sign-in", ""); got != `{"oidc":true,"password":false}` {
		t.Errorf("methods: %s", got)
	}
	_, got, _ := do("POST", "/forts/one/api/sign-in/start", `{"return_to":"/?x=1"}`)
	var answer struct {
		URL string `json:"auth_url"`
	}
	if json.Unmarshal([]byte(got), &answer) != nil || answer.URL == "" {
		t.Fatalf("start: %s", got)
	}
	resp, err := c.Get(answer.URL)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if at := resp.Request.URL.String(); at != origin+"/?x=1" {
		t.Errorf("came back to %s", at)
	}
	if _, got, _ := do("GET", "/forts/one/api/session", ""); got != `{"authenticated":true,"role":"admin"}` {
		t.Errorf("session: %s", got)
	}
	if status, _, _ := do("GET", "/forts/one/api/sharkfin/api/v1/messages", ""); status != 200 {
		t.Errorf("a service: %d", status)
	}
	if status, _, _ := do("POST", "/forts/one/api/sign-out", ""); status != 204 {
		t.Errorf("sign-out: %d", status)
	}
	if _, got, _ := do("GET", "/forts/one/api/session", ""); got != `{"authenticated":false}` {
		t.Errorf("after the sign-out: %s", got)
	}
	i.down()
	for _, secret := range []string{"refresh-", "sf-session-", "access-jwt", "code=", "eyJ"} {
		if strings.Contains(i.log.String(), secret) {
			t.Errorf("the log has %q", secret)
		}
	}
}
