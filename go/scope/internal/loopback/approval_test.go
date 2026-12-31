// SPDX-License-Identifier: Apache-2.0

package loopback

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"strings"
	"testing"
	"testing/fstest"
)

func approval(t *testing.T) client {
	web := fstest.MapFS{"index.html": {Data: []byte("shell")}, "sudo-approval.html": {Data: []byte("review")},
		"assets/a.js": {Data: []byte("let a")}, "assets/worker.js": {Data: []byte("let w")}, "secret.txt": {Data: []byte("no")}, "new-browser.html": {Data: []byte("another window's")}}
	s, err := StartApproval(ApprovalPage(web, "sudo-approval.html"), func(_ context.Context, command string, _ json.RawMessage) (any, error) { return command, nil }, "answer")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	_, port, _ := net.SplitHostPort(s.host)
	return client{t, s, "127.0.0.1:" + port}
}

func TestApprovalPage(t *testing.T) {
	c := approval(t)
	for path, want := range map[string]string{
		"/": "review", "/assets/a.js": "let a",
		"/index.html": "", "/new-browser.html": "", "/secret.txt": "", "/assets/": "", "/assets/../secret.txt": "",
		"/forts/home/api/flow/v1/x": "", "/ws/shell": "", "/api/forts": "",
	} {
		resp := c.do("GET", path, "", c.good())
		body, _ := io.ReadAll(resp.Body)
		if got := string(body); want != "" && got != want || want == "" && resp.StatusCode == 200 {
			t.Errorf("%s: %d %q", path, resp.StatusCode, got)
		}
		policy := resp.Header.Get("Content-Security-Policy")
		if !strings.Contains(policy, "default-src 'none'") || strings.Contains(policy, "https:") || strings.Contains(policy, "unsafe-eval") ||
			strings.Contains(policy, "blob:") || !strings.Contains(policy, "script-src 'self';") || !strings.Contains(policy, "worker-src 'self';") {
			t.Errorf("%s: policy %q", path, policy)
		}
	}
}

// Scripts are coloured in a worker. Only the approval page may start one, and only from
// its own static files.
func TestWorkers(t *testing.T) {
	main, review := start(t), approval(t)
	worker := func(c client, change ...string) map[string]string {
		return c.good(append([]string{TokenHeader, "", "Origin", "", "Sec-Fetch-Dest", "worker"}, change...)...)
	}
	for name, r := range map[string]struct {
		c            client
		method, path string
		h            map[string]string
		want         int
	}{
		"the approval page's":        {review, "GET", "/assets/worker.js", worker(review), 200},
		"its headers alone":          {review, "HEAD", "/assets/worker.js", worker(review), 200},
		"the main page's":            {main, "GET", "/assets/worker.js", worker(main), 403},
		"the main page's, token too": {main, "GET", "/assets/worker.js", main.good("Sec-Fetch-Dest", "worker"), 403},
		"the page itself":            {review, "GET", "/", worker(review), 403},
		"a command":                  {review, "GET", invokePath, worker(review), 403},
		"a command sent":             {review, "POST", invokePath, review.good("Sec-Fetch-Dest", "worker"), 403},
		"a command by a detour":      {review, "GET", "/assets/.." + invokePath, worker(review), 403},
		"the old command path":       {review, "GET", "/_workfort/invoke", worker(review), 403},
		"an API":                     {review, "GET", "/api/forts", worker(review), 403},
		"another script":             {review, "GET", "/remoteEntry.js", worker(review), 403},
		"a POST":                     {review, "POST", "/assets/worker.js", worker(review), 403},
		"another site's":             {review, "GET", "/assets/worker.js", worker(review, "Sec-Fetch-Site", "cross-site"), 403},
		"without the cookie":         {review, "GET", "/assets/worker.js", worker(review, "Cookie", ""), 401},
		"a shared worker":            {review, "GET", "/assets/worker.js", worker(review, "Sec-Fetch-Dest", "sharedworker"), 403},
		"a service worker":           {review, "GET", "/assets/worker.js", worker(review, "Sec-Fetch-Dest", "serviceworker"), 403},
	} {
		if resp := r.c.do(r.method, r.path, "", r.h); resp.StatusCode != r.want {
			t.Errorf("%s: %d, want %d", name, resp.StatusCode, r.want)
		}
	}
}

// The main page runs the interfaces of the fort's services. With all that it has, it
// gets nowhere at the approval window's server, and the other way round.
func TestApprovalIsOutOfTheMainPagesReach(t *testing.T) {
	main, review := start(t), approval(t)
	if main.s.cookie == review.s.cookie || main.s.token == review.s.token || main.s.origin == review.s.origin {
		t.Fatal("the servers share a secret")
	}
	const answer = `{"command":"answer","args":{}}`
	if resp := review.do("POST", invokePath, answer, review.good()); resp.StatusCode != 200 {
		t.Fatalf("control: %d", resp.StatusCode)
	}
	if resp := main.do("POST", invokePath, answer, main.good()); resp.StatusCode != 403 {
		t.Errorf("the main server knows the command: %d", resp.StatusCode)
	}
	own := main.good()
	for name, h := range map[string]map[string]string{
		"as itself":                        own,
		"with the review window's host":    review.good("Origin", main.s.origin, "Sec-Fetch-Site", "cross-site"),
		"with its own cookie":              review.good("Cookie", own["Cookie"]),
		"with its own token":               review.good(TokenHeader, main.s.token),
		"without a token":                  review.good(TokenHeader, ""),
		"as another port of the same site": review.good("Sec-Fetch-Site", "same-site"),
	} {
		if resp := review.do("POST", invokePath, answer, h); resp.StatusCode == 200 {
			t.Errorf("answered the main page %s", name)
		}
	}
}
