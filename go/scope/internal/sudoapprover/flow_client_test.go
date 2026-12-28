// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"slices"
	"testing"
)

// What the client for Flow sends, and what it makes of the answers.

type flowCall struct {
	line, body string
	token      bool
}

type cannedAnswer struct {
	status int
	body   string
}

// cannedFlow gives these answers in turn, and notes the calls. Read them once all were made.
func cannedFlow(t *testing.T, answers ...cannedAnswer) (*httptest.Server, *[]flowCall) {
	t.Helper()
	calls := &[]flowCall{}
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		n := len(*calls)
		*calls = append(*calls, flowCall{r.Method + " " + r.URL.RequestURI(), string(b), r.Header.Get("Authorization") == "Bearer secret"})
		if n >= len(answers) {
			t.Errorf("one call too many: %s", r.URL)
			return
		}
		if answers[n].status == http.StatusFound {
			w.Header().Set("Location", "/elsewhere")
		}
		if answers[n].body == "cut off" {
			w.Header().Set("Content-Length", "100")
		}
		w.WriteHeader(answers[n].status)
		_, _ = io.WriteString(w, answers[n].body)
	}))
	t.Cleanup(s.Close)
	return s, calls
}

func clientConfig(t *testing.T, url string) *RemoteConfig {
	t.Helper()
	token := join(tempDir(t), "token")
	check(t, os.WriteFile(token, []byte("secret\n"), 0o600))
	return &RemoteConfig{MachineID: "web-1", FlowURL: url + "/", FlowInstance: "ins_1", TokenFile: token}
}

func testFlowClient(t *testing.T, url string) *flowClient {
	t.Helper()
	f, err := newFlowClient(clientConfig(t, url), me())
	check(t, err)
	t.Cleanup(f.close)
	return f
}

func TestFlowClientCalls(t *testing.T) {
	approval := func(id string) string {
		return fmt.Sprintf(`{"id":%q,"decision":"approved","signature":{"key_id":"k","algorithm":"a","statement":"AP8=","signature":"/gE="}}`, id)
	}
	server, calls := cannedFlow(t,
		cannedAnswer{200, `[]`},
		// Lists may come in a wrapper later.
		cannedAnswer{200, `{"items":[{"id":"wi_1","current_step_id":"stp_sudo_web-1_waiting","rank":5,"assignee":null,
			"fields":{"machine_id":"web-1","request_id":"r1","request_sha256":"ab","n":1}}]}`},
		cannedAnswer{200, `[]`},
		cannedAnswer{200, `{}`},
		cannedAnswer{201, `{"id":"wi_2"}`},
		cannedAnswer{201, `{"id":"att_1"}`},
		cannedAnswer{200, `[{"id":"att_1","filename":"f","size_bytes":3}]`},
		cannedAnswer{200, `{"id":"wi_2"}`},
		cannedAnswer{200, `{"id":"wi_2"}`},
		cannedAnswer{200, "[" + approval("one") + "," + approval("two") + "]"},
	)
	f := testFlowClient(t, server.URL)
	items, err := f.openItems()
	check(t, err)
	if len(items) != 1 || items[0].step != "waiting" || items[0].requestID != "r1" {
		t.Fatal(items)
	}
	id, err := f.create(newItem{"t", "d", map[string]string{"request_id": "r2"}})
	check(t, err)
	if id != "wi_2" {
		t.Fatal(id)
	}
	check(t, f.attach("wi_2", "f", []byte("{ }")))
	files, err := f.attachments("wi_2")
	check(t, err)
	if !slices.Equal(files, []attachment{{"f", 3}}) {
		t.Fatal(files)
	}
	check(t, f.setFields("wi_2", map[string]string{"x": "y"}))
	check(t, f.transition("wi_2", "draft_waiting", "why"))
	last, err := f.lastAnswer("wi_2")
	check(t, err)
	if last.id != "two" || last.decision != "approved" || string(last.signature.Statement) != "\x00\xff" {
		t.Fatal(last)
	}
	var lines []string
	for _, c := range *calls {
		if !c.token {
			t.Fatal("no token with " + c.line)
		}
		lines = append(lines, c.line)
	}
	var want []string
	for _, step := range []string{"draft", "waiting", "approved", "refused"} {
		want = append(want, "GET /v1/instances/ins_1/items?horizon=all&step_id=stp_sudo_web-1_"+step)
	}
	want = append(want, "POST /v1/instances/ins_1/items", "POST /v1/items/wi_2/attachments?filename=f",
		"GET /v1/items/wi_2/attachments", "PATCH /v1/items/wi_2", "POST /v1/items/wi_2/transition", "GET /v1/items/wi_2/approvals")
	if !slices.Equal(lines, want) {
		t.Fatalf("got %q", lines)
	}
	// Byte for byte: its hash is what gets signed.
	if (*calls)[5].body != "{ }" {
		t.Fatal((*calls)[5].body)
	}
	for n, body := range map[int]object{
		4: {"title": "t", "description": "d", "fields": object{"request_id": "r2"}},
		7: {"fields_patch": object{"x": "y"}},
		8: {"transition_id": "draft_waiting", "reason": "why"},
	} {
		if got := parseObject(t, []byte((*calls)[n].body)); !reflect.DeepEqual(got, body) {
			t.Fatal(got)
		}
	}
}

func TestFlowClientErrors(t *testing.T) {
	const why = `{"title":"Nope","detail":"not\nnow"}`
	server, _ := cannedFlow(t, cannedAnswer{404, why}, cannedAnswer{409, why}, cannedAnswer{401, why}, cannedAnswer{429, why},
		cannedAnswer{503, why}, cannedAnswer{302, ""}, cannedAnswer{200, "<html"}, cannedAnswer{200, "cut off"})
	f := testFlowClient(t, server.URL)
	if i, err := f.item("wi_1"); i != nil || err != nil {
		t.Fatal(i, err)
	}
	if err := f.transition("wi_1", "a_b", ""); !reflect.DeepEqual(err, error(&flowRefusal{409, "HTTP 409 not now"})) {
		t.Fatal(err)
	}
	unavailable := func() {
		t.Helper()
		if _, err := f.item("wi_1"); err == nil || isRefusal(err) {
			t.Fatal(err)
		}
	}
	for range 6 {
		unavailable()
	}
	server.Close()
	unavailable()
}

func TestEachEventIsAHint(t *testing.T) {
	server, calls := cannedFlow(t,
		cannedAnswer{200, ": connected\n\n: keepalive\n\nevent: gate.approved\ndata: {\"item_id\":\"wi_1\"}\n\nevent: new\ndata: ?\n\n"},
		cannedAnswer{403, `{"detail":"no"}`})
	f, hints := testFlowClient(t, server.URL), 0
	check(t, f.follow(func() { hints++ }))
	if err := f.follow(func() { hints++ }); err == nil || err.Error() != "HTTP 403 no" || hints != 3 {
		t.Fatal(err, hints)
	}
	if c := (*calls)[0]; c.line != "GET /v1/instances/ins_1/events" || !c.token {
		t.Fatal(c)
	}
}

func TestCredentialsThatOthersCanReadAreRefused(t *testing.T) {
	c := clientConfig(t, "http://127.0.0.1:1")
	makes := func(trusted uint32, ok bool) {
		t.Helper()
		if _, err := newFlowClient(c, trusted); (err == nil) != ok {
			t.Fatal(err)
		}
	}
	makes(me(), true)
	check(t, os.Chmod(c.TokenFile, 0o640))
	makes(me(), false)
	check(t, os.Chmod(c.TokenFile, 0o600))
	makes(me()+1, false)
	for _, text := range []string{"\n", "a\nX-Other: b"} {
		check(t, os.WriteFile(c.TokenFile, []byte(text), 0o600))
		makes(me(), false)
	}
}
