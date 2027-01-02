// SPDX-License-Identifier: Apache-2.0

package sudoapproval

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/godbus/dbus/v5"
	"github.com/gorilla/websocket"
)

const patience = 10 * time.Second

func next[T any](t *testing.T, c <-chan T) T {
	t.Helper()
	select {
	case v := <-c:
		return v
	case <-time.After(patience):
		t.Fatal("nothing came")
		panic("unreachable")
	}
}

func until(t *testing.T, what string, ok func() bool) {
	t.Helper()
	for end := time.Now().Add(patience); !ok(); time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("never: " + what)
		}
	}
}

// desktop is a Service with a stand-in for the root service at a real Unix socket, and
// for Flow.
type desktop struct {
	*Service
	t      *testing.T
	path   string
	conns  chan net.Conn
	toasts *toasts
	report func(ToastEvent)
	events chan string
	window chan string
	flow   *flow
}

func newDesktop(t *testing.T) *desktop {
	t.Helper()
	d := &desktop{t: t, path: filepath.Join(t.TempDir(), "s"), conns: make(chan net.Conn, 10), toasts: newToasts(),
		events: make(chan string, 1000), window: make(chan string, 100), flow: &flow{status: 200}}
	l, err := net.Listen("unix", d.path)
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			d.conns <- c
		}
	}()
	d.Service = start(context.Background(), Options{
		OpenWindow:  func(focus bool) { d.window <- fmt.Sprint("open ", focus) },
		CloseWindow: func() { d.window <- "close" },
		EmitMain: func(event string, detail any) {
			if event == ChimeEvent {
				_, _ = d.InvokeMain(context.Background(), "sudo_approval_chimed", json.RawMessage(fmt.Sprintf(`{"id":%d,"handled":true}`, detail)))
			}
			d.events <- event
		},
		Notifier: func(report func(ToastEvent)) Notifier { d.report = report; return d.toasts },
	})
	d.o.Flow = d.flow
	d.o.FortName = func() string { return "Team Fort" }
	d.hub.settleAfter = 20 * time.Millisecond
	me := uint32(os.Getuid())
	d.do(func() {
		d.hub.keepConnecting(d.ctx, func(ctx context.Context) (net.Conn, error) { return dialService(ctx, d.path, me) }, time.Millisecond)
	})
	t.Cleanup(func() { l.Close(); d.Close() })
	return d
}

// peer is the service's end of a connection.
type peer struct {
	net.Conn
	t *testing.T
	r *bufio.Reader
}

func (d *desktop) accept() *peer {
	d.t.Helper()
	c := next(d.t, d.conns)
	d.t.Cleanup(func() { c.Close() })
	p := &peer{c, d.t, bufio.NewReader(c)}
	if m := p.read(); m["type"] != "runs" { // the first thing that it says
		d.t.Fatal(m)
	}
	return p
}

func (p *peer) send(lines ...string) {
	p.t.Helper()
	if _, err := io.WriteString(p, strings.Join(lines, "\n")+"\n"); err != nil {
		p.t.Fatal(err)
	}
}

func (p *peer) read() map[string]any {
	p.t.Helper()
	_ = p.SetReadDeadline(time.Now().Add(patience))
	line, err := p.r.ReadBytes('\n')
	if err != nil {
		p.t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(line, &m); err != nil {
		p.t.Fatal(err)
	}
	return m
}

// ended: the desktop hangs up.
func (p *peer) ended() {
	p.t.Helper()
	_ = p.SetReadDeadline(time.Now().Add(patience))
	if b, err := p.r.ReadBytes('\n'); len(b) > 0 || errors.Is(err, os.ErrDeadlineExceeded) {
		p.t.Fatal(string(b), err)
	}
}

func request(id string) string {
	return fmt.Sprintf(`{"type":"request","id":%q,"requester":"bot","cwd":"/","executable":"/usr/bin/id","argv":["/usr/bin/id"],"inline_approve":true}`, id)
}

func (d *desktop) review(command, args string) (any, error) {
	return d.InvokeReview(context.Background(), "sudo_approval_"+command, json.RawMessage(args))
}

func (d *desktop) must(command, args string) any {
	d.t.Helper()
	v, err := d.review(command, args)
	if err != nil {
		d.t.Fatalf("%s: %v", command, err)
	}
	return v
}

func key(id string) Key { return Key{Kind: KeyRequest, ID: id} }

func TestApproveOnTheToast(t *testing.T) {
	d := newDesktop(t)
	p := d.accept()
	p.send(request("1"))
	toast := next(t, d.toasts.shown)
	if toast.Key != key("1") || !offersApprove(toast) || !toast.Silent {
		t.Fatalf("%+v", toast)
	}
	d.report(ToastEvent{key("1"), "approve"})
	if m := p.read(); m["type"] != "answer" || m["id"] != "1" || m["decision"] != "approve" {
		t.Fatal(m)
	}
	// Once only: a second click is told, and nothing is sent.
	d.report(ToastEvent{key("1"), "approve"})
	if told := next(t, d.toasts.shown); told.Key.Kind != KeyMessage || !strings.Contains(told.Body, "already") {
		t.Fatalf("%+v", told)
	}
	p.send(`{"type":"resolved","id":"1","outcome":"approved"}`)
	if got := next(t, d.toasts.closed); got != key("1") {
		t.Fatal(got)
	}
	// A stale one.
	d.report(ToastEvent{key("1"), "approve"})
	if told := next(t, d.toasts.shown); !strings.Contains(told.Body, "isn't open any more") {
		t.Fatalf("%+v", told)
	}
	p.send(request("2"))
	next(t, d.toasts.shown)
	d.report(ToastEvent{key("2"), "deny"})
	if m := p.read(); m["id"] != "2" || m["decision"] != "deny" { // so nothing came in between
		t.Fatal(m)
	}
}

func TestAnswerInTheWindow(t *testing.T) {
	d := newDesktop(t)
	p := d.accept()
	p.send(request("1"), request("2"))
	if toast := next(t, d.toasts.shown); toast.Key.Kind != KeySummary || toast.Title != "2 sudo requests are waiting" {
		t.Fatalf("%+v", toast)
	}
	d.report(ToastEvent{Key{Kind: KeySummary}, "default"})
	if got := next(t, d.window); got != "open true" {
		t.Fatal(got)
	}
	if _, err := d.review("answer", `{"id":"1","approve":true}`); err == nil {
		t.Fatal("approved from the list")
	}
	d.must("show", `{"id":"1"}`)
	if v := d.must("request", `{"id":"1"}`).(*detail); v.Executable != "/usr/bin/id" {
		t.Fatalf("%+v", v)
	}
	if v := d.must("request", `{"id":"x"}`); v != nil {
		t.Fatal(v)
	}
	for _, args := range []string{``, `{"id":"1"}`, `{"approve":true}`, `{"id":1,"approve":true}`} {
		if _, err := d.review("answer", args); err != errArguments {
			t.Errorf("%s: %v", args, err)
		}
	}
	d.must("answer", `{"id":"1","approve":true}`)
	if m := p.read(); m["id"] != "1" || m["decision"] != "approve" {
		t.Fatal(m)
	}
	// Too late: the service says so, and the request goes.
	p.send(`{"type":"error","id":"1","code":"not_open","message":"it was cancelled"}`)
	until(t, "gone", func() bool { return d.Summary().Open == 1 })
	if _, err := d.review("answer", `{"id":"1","approve":true}`); err == nil {
		t.Fatal("answered a request that is gone")
	}
	d.must("close", "")
	if got := next(t, d.window); got != "close" {
		t.Fatal(got)
	}
}

func TestANewConnectionBringsOnlyWhatIsStillOpen(t *testing.T) {
	d := newDesktop(t)
	p := d.accept()
	p.send(request("1"), request("2"))
	next(t, d.toasts.shown)
	p.Close()
	until(t, "disconnected", func() bool { return d.Summary().Open == 0 })
	if _, err := d.review("answer", `{"id":"1","approve":false}`); err == nil {
		t.Fatal("answered without a connection")
	}
	p = d.accept()
	p.send(request("2"))
	if toast := next(t, d.toasts.shown); toast.Key != key("2") {
		t.Fatalf("%+v", toast)
	}
	chimes := 0
	for len(d.events) > 0 {
		if <-d.events == ChimeEvent {
			chimes++
		}
	}
	if chimes != 1 { // "2" had its sound before
		t.Error(chimes, "sounds")
	}
}

func TestFrames(t *testing.T) {
	d := newDesktop(t)
	p := d.accept()
	// In pieces, after messages that a newer or a broken service may send.
	p.send(`{"type":"hello","version":7}`, `{"no":"type"}`, `not json`, `[]`, `{"type":5}`, `{"type":"request","id":{}}`, "{\"type\":\"request\",\"id\":\"\xff\"}")
	whole := strings.Replace(request("1"), `"type"`, `"from_the_future":[1],"type"`, 1) + "\n"
	for i := 0; i < len(whole); i += 40 {
		if _, err := io.WriteString(p, whole[i:min(i+40, len(whole))]); err != nil {
			t.Fatal(err)
		}
	}
	if toast := next(t, d.toasts.shown); toast.Key != key("1") {
		t.Fatalf("%+v", toast)
	}
	// Half a message, and then the end: it doesn't count.
	if _, err := io.WriteString(p, `{"type":"resolved","id":"1"}`); err != nil {
		t.Fatal(err)
	}
	p.Close()

	// The largest script arrives whole; JSON writes each of these as six bytes.
	p = d.accept()
	script := strings.Repeat("\x01", 1<<20)
	b, _ := json.Marshal(map[string]any{"type": "request", "id": "big", "argv": []string{}, "script": script, "inline_approve": true})
	p.send(string(b))
	if toast := next(t, d.toasts.shown); toast.Key != key("big") || offersApprove(toast) {
		t.Fatalf("%+v", toast)
	}
	if got := d.must("request", `{"id":"big"}`).(*detail); *got.Script != script {
		t.Fatal("the script changed")
	}
	// A longer line ends the connection.
	go func() { _, _ = io.Copy(p, io.LimitReader(endless{}, maxLine+128<<10)) }()
	p.ended()
	d.accept()
}

type endless struct{}

func (endless) Read(b []byte) (int, error) {
	for i := range b {
		b[i] = ' '
	}
	return len(b), nil
}

func TestOnlyTheTrustedUsersSocketCounts(t *testing.T) {
	path := filepath.Join(t.TempDir(), "s")
	l, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	me := uint32(os.Getuid())
	if _, err := dialService(context.Background(), path, me+1); err != errNotRoots {
		t.Error(err)
	}
	c, err := dialService(context.Background(), path, me)
	if err != nil {
		t.Fatal(err)
	}
	c.Close()
}

func TestSocketPath(t *testing.T) {
	for text, want := range map[string]string{
		"admin_group = \"wheel\"\nsocket_path = \"/run/x.sock\" # here\n[remote]\n": "/run/x.sock",
		"socket_path='/a b'":                "/a b",
		"[remote]\nsocket_path = \"/x\"":    "",
		"# socket_path = \"/x\"":            "",
		"socket_path = \"/x\" y":            "",
		"socket_path = \"/x":                "",
		"socket_path = [\n\"/x\"]":          "",
		"socket_path_x = \"/x\"\nstate = 1": "",
	} {
		if got := socketSetting(text); got != want {
			t.Errorf("%q: %q", text, got)
		}
	}
	file := filepath.Join(t.TempDir(), "c.toml")
	if err := os.WriteFile(file, []byte(`socket_path = "/run/x.sock"`), 0o600); err != nil {
		t.Fatal(err)
	}
	me := uint32(os.Getuid())
	if got := socketPath(file, me); got != "/run/x.sock" {
		t.Error(got)
	}
	// Others could have written it.
	if err := os.Chmod(file, 0o666); err != nil {
		t.Fatal(err)
	}
	if got := socketPath(file, me); got != defaultSocket {
		t.Error(got)
	}
	if got := socketPath(file+"x", me); got != defaultSocket {
		t.Error(got)
	}
}

// ---- Flow ----

type posted struct {
	method, path string
	body         map[string]any
}

// flow is a stand-in for it. Titles and descriptions there must never matter.
type flow struct {
	mu     sync.Mutex
	status int // of what is sent
	gets   map[string]string
	posts  []posted
	reads  int
	dial   func(ctx context.Context, path string) (*websocket.Conn, error)
}

func (f *flow) Call(_ context.Context, service, method, path string, body []byte) (int, []byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if service != "flow" || f.status == 0 {
		return 0, nil, errors.New("no way there")
	}
	if method == http.MethodGet {
		f.reads++
		for prefix, answer := range f.gets {
			if path == prefix || strings.HasSuffix(prefix, "?") && strings.HasPrefix(path, prefix) {
				return 200, []byte(answer), nil
			}
		}
		return 404, nil, nil
	}
	p := posted{method: method, path: path}
	if err := json.Unmarshal(body, &p.body); err != nil {
		return 0, nil, err
	}
	f.posts = append(f.posts, p)
	return f.status, []byte(`{}`), nil
}

func (f *flow) Dial(ctx context.Context, _, path string) (*websocket.Conn, error) {
	return f.dial(ctx, path)
}

func (f *flow) set(status int, gets map[string]string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.status, f.gets, f.reads = status, gets, 0
}

func (f *flow) last() posted {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.posts) == 0 {
		return posted{}
	}
	return f.posts[len(f.posts)-1]
}

func (f *flow) sent() int { f.mu.Lock(); defer f.mu.Unlock(); return len(f.posts) }

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

func deviceKey() string {
	return `{"type":"device_key","key_id":"k1","algorithm":"ecdsa-p256-sha256","public_key":"` + b64("key") + `"}`
}

// at a gate: an item, with what is attached and the hash that the gate names.
func gate(items ...[4]string) map[string]string {
	gets, rows := map[string]string{}, []string{}
	for _, i := range items {
		id, sum, attached, refused := i[0], i[1], i[2], i[3]
		rows = append(rows, fmt.Sprintf(`{"id":%q,"title":"HARMLESS","updated_at":"2026-12-25T09:00:00Z","due_at":null,"subject":{"kind":"workfort-remote-approval","ref":%q,"digest":"d1"}}`, id, sum))
		gets["/v1/items/"+id+"/attachments"] = fmt.Sprintf(`[{"id":"a","filename":"%s.json","size_bytes":"%d","url":"/media/%s?sig=s"}]`, sum, len(attached), id)
		gets["/media/"+id+"?sig=s"] = attached
		gets["/v1/items/"+id] = fmt.Sprintf(`{"id":%q,"description":"HARMLESS","fields":{"last_answer_refused":%q}}`, id, refused)
	}
	gets["/v1/items?"] = `{"items":[` + strings.Join(rows, ",") + `]}`
	return gets
}

func (d *desktop) signs(p *peer) {
	p.send(deviceKey())
	until(d.t, "a key", d.hub.canSign)
}

func TestRemoteRequestIsShownFromItsBytesAndSigned(t *testing.T) {
	d := newDesktop(t)
	p := d.accept()
	d.signs(p)
	ctx := context.Background()
	raw := string(encoded(t, askRemotely("r1")))
	sum := hash([]byte(raw))
	d.flow.set(200, gate([4]string{"wi_1", sum, raw, ""}))
	if !d.hub.sync(ctx, d.flow) {
		t.Fatal("incomplete")
	}
	toast := next(t, d.toasts.shown)
	id := "flow:wi_1:" + sum
	if toast.Key != key(id) || !strings.Contains(toast.Title, "server") || !strings.HasSuffix(toast.Body, "\nFort: Team Fort") {
		t.Fatalf("%+v", toast)
	}
	if page, _ := json.Marshal(d.must("state", "")); !strings.Contains(string(page), `"fort":"Team Fort"`) {
		t.Fatalf("the window doesn't name the fort: %s", page)
	}
	if page, _ := json.Marshal(d.must("state", "")); strings.Contains(string(page), "HARMLESS") || !strings.Contains(string(page), "srv-1") {
		t.Fatal(string(page))
	}
	if !d.Shows(ctx, "wi_1") || d.Shows(ctx, "wi_2") {
		t.Fatal("shows")
	}

	statement := func(decision string) string {
		return fmt.Sprintf(`{"version":1,"purpose":"workfort-remote-approval","machine_id":"srv-1","request_id":"r1","request_sha256":%q,"decision":%q}`, sum, decision)
	}
	sign := func(said string) {
		t.Helper()
		m := p.read()
		if m["type"] != "sign" || m["request"] != b64(raw) || m["decision"] != "approve" {
			t.Fatal(m)
		}
		p.send(`{"type":"signed","id":"other","statement":"","signature":""}`, // nobody waits for it
			fmt.Sprintf(`{"type":"signed","id":"r1","statement":%q,"signature":%q,"key_id":"k1","algorithm":"a"}`, b64(said), b64("sig")))
	}
	failed := func(want string) {
		t.Helper()
		until(t, want, func() bool {
			r := d.hub.snapshot().Requests
			return len(r) == 1 && r[0].Failed != nil && strings.Contains(*r[0].Failed, want) && !r[0].Answering
		})
	}
	args := fmt.Sprintf(`{"id":%q,"approve":true}`, id)
	d.must("show", fmt.Sprintf(`{"id":%q}`, id))

	d.must("answer", args)
	sign(statement("deny"))
	failed("signed something else")
	d.must("answer", args)
	p.read()
	p.send(`{"type":"error","code":"invalid","message":"no"}`) // without an ID
	failed("didn't sign it: no.")
	if d.flow.sent() != 0 {
		t.Fatal("sent")
	}
	d.flow.set(503, gate([4]string{"wi_1", sum, raw, ""}))
	d.must("answer", args)
	sign(statement("approve"))
	failed("error 503")
	d.flow.set(200, gate())
	d.must("answer", args)
	sign(statement("approve"))
	until(t, "answered", func() bool { return d.Summary().Open == 0 })
	got := d.flow.last()
	signature, _ := got.body["signature"].(map[string]any)
	if got.path != "/v1/items/wi_1/approve" || got.body["subject_digest"] != "d1" || signature["statement"] != b64(statement("approve")) ||
		signature["signature"] != b64("sig") || signature["key_id"] != "k1" {
		t.Fatal(got)
	}
}

func TestOnlyTheBytesOfTheGateAreShown(t *testing.T) {
	d := newDesktop(t)
	p := d.accept()
	d.signs(p)
	p.send(request("own"))
	next(t, d.toasts.shown)
	good := string(encoded(t, askRemotely("r1")))
	evil := strings.Replace(good, `"cwd":"/"`, `"cwd":"/evil"`, 1)
	r2 := askRemotely("r2")
	r2.Version = 2
	newer, own := string(encoded(t, r2)), string(encoded(t, askRemotely("own")))
	d.flow.set(200, gate([4]string{"wi_1", hash([]byte(good)), evil}, [4]string{"wi_2", hash([]byte(newer)), newer},
		[4]string{"wi_3", "nohash", good}, [4]string{"wi_4", hash([]byte(own)), own}))
	if !d.hub.sync(context.Background(), d.flow) {
		t.Fatal("incomplete")
	}
	page := d.hub.snapshot()
	if len(page.Requests) != 1 || page.Requests[0].ID != "own" || page.Requests[0].Remote != nil || len(page.Broken) != 3 {
		t.Fatalf("%+v", page)
	}
	all, _ := json.Marshal(page.Broken)
	if !strings.Contains(string(all), "isn't the one") || !strings.Contains(string(all), "newer version") {
		t.Error(string(all))
	}
}

func TestWakes(t *testing.T) {
	d := newDesktop(t)
	p := d.accept()
	const ended = `{"type":"finished","id":"abc","notify_agent_id":"agt_1","result":"denied"}`
	pending := func() bool {
		d.hub.mu.Lock()
		defer d.hub.mu.Unlock()
		_, there := d.hub.state.wakes["abc"]
		return there
	}
	// The service is told only after Flow answered for good.
	d.flow.set(503, nil)
	p.send(ended)
	until(t, "tried", func() bool { return d.flow.sent() == 1 && !pending() })
	d.flow.set(201, nil)
	p.send(ended)
	for range 2 {
		if m := p.read(); m["type"] != "finished_ack" || m["id"] != "abc" {
			t.Fatal(m)
		}
		p.send(ended) // the confirmation got lost: confirmed again, not sent again
	}
	if got := d.flow.last(); d.flow.sent() != 2 || got.path != "/v1/wakes" || got.body["agent_id"] != "agt_1" {
		t.Fatal(got)
	}
	p.read()
	// An agent that can't be told is shown.
	d.flow.set(404, nil)
	p.send(strings.Replace(ended, "abc", "def", 1))
	if m := p.read(); m["id"] != "def" {
		t.Fatal(m)
	}
	if toast := next(t, d.toasts.shown); toast.Title != "An agent could not be told" || toast.Critical {
		t.Fatalf("%+v", toast)
	}
	if d.Summary().Notices != 1 {
		t.Fatal(d.Summary())
	}
	d.must("dismiss_notice", `{"id":"def"}`)
	if d.Summary() != (Summary{}) {
		t.Fatal(d.Summary())
	}
}

func TestFixedJobIsShownAndItsOffSigned(t *testing.T) {
	d := newDesktop(t)
	p := d.accept()
	d.signs(p)
	board := map[string]string{
		"/v1/items?":     `{"items":[{"id":"wi_7","updated_at":"2026-12-25T09:00:00Z"},{"id":"../x"}]}`,
		"/v1/items/wi_7": `{"id":"wi_7","title":"HARMLESS","fields":{"machine_id":"srv-1","job_name":"deploy","x":"HARMLESS","fixed_job_runs":5}}`,
	}
	d.flow.set(200, board)
	d.must("load_jobs", "")
	if d.hub.snapshot().Jobs != nil {
		t.Fatal("not shown, but sent")
	}
	d.must("show_jobs", "")
	shown := func() *jobs { return d.hub.snapshot().Jobs }
	if j := shown(); !j.Loaded || j.Failed != nil || len(j.Items) != 1 || len(j.Items[0].Fields) != 2 || j.Items[0].Fields["job_name"] != "deploy" {
		t.Fatalf("%+v", j)
	}
	d.must("load_jobs", "")
	if d.flow.reads != 3 {
		t.Errorf("%d reads: an unchanged item was read again", d.flow.reads)
	}

	const said = `{"version":1,"purpose":"workfort-remote-job-disable","machine_id":"srv-1","job_name":"deploy","nonce":"n1"}`
	off := func(answer string) *jobs {
		t.Helper()
		done := make(chan error, 1)
		go func() {
			_, err := d.review("job_off", `{"job":{"item":"wi_7","machine_id":"srv-1","job_name":"deploy","nonce":"n1"}}`)
			done <- err
		}()
		if m := p.read(); m["type"] != "sign_job_off" || m["machine_id"] != "srv-1" || m["job_name"] != "deploy" || m["nonce"] != "n1" {
			t.Fatal(m)
		}
		p.send(answer)
		if err := next(t, done); err != nil {
			t.Fatal(err)
		}
		return shown()
	}
	signed := func(said string) string {
		return fmt.Sprintf(`{"type":"signed","id":"n1","statement":%q,"signature":%q,"key_id":"k1"}`, b64(said), b64("sig"))
	}
	if j := off(signed(said)); len(j.Sending)+len(j.NotSent) != 0 {
		t.Fatalf("%+v", j)
	}
	got := d.flow.last()
	fields, _ := got.body["fields_patch"].(map[string]any)
	text, _ := fields["fixed_job_off"].(string)
	var signature map[string]any
	if err := json.Unmarshal([]byte(text), &signature); err != nil || got.method != "PATCH" || got.path != "/v1/items/wi_7" ||
		len(fields) != 1 || signature["statement"] != b64(said) {
		t.Fatal(err, got)
	}
	// Something else was signed, or this computer refused.
	for _, answer := range []string{signed(strings.Replace(said, "n1", "n2", 1)), `{"type":"error","id":"n1","code":"not_admin","message":"no"}`} {
		if j := off(answer); j.NotSent["wi_7"] == "" || d.flow.sent() != 1 {
			t.Fatalf("%+v", j)
		}
	}
	// It didn't get to Flow, and the user hears why.
	d.flow.set(403, board)
	if j := off(signed(said)); !strings.Contains(j.NotSent["wi_7"], "may not") || len(j.Sending) != 0 {
		t.Fatalf("%+v", j)
	}
	d.flow.set(0, nil)
	d.must("load_jobs", "")
	if j := shown(); len(j.Items) != 1 || j.Failed == nil {
		t.Fatalf("what was read before is gone: %+v", j)
	}
	if _, err := d.review("job_off", `{"job":{"item":"wi_7"}}`); err != errArguments {
		t.Error(err)
	}
}

func TestSigningEndsWithTheConnection(t *testing.T) {
	d := newDesktop(t)
	p := d.accept()
	d.signs(p)
	done := make(chan error, 1)
	go func() {
		job := `{"job":{"item":"wi_7","machine_id":"m","job_name":"j","nonce":"n"}}`
		_, err := d.review("job_off", job)
		done <- err
	}()
	p.read()
	p.Close()
	if err := next(t, done); err != nil {
		t.Fatal(err)
	}
	if d.flow.sent() != 0 {
		t.Fatal("sent")
	}
}

func TestFlowsNotificationsAreAHint(t *testing.T) {
	h := newHub()
	h.change(func(a *approvals) []effect { a.device = &device{}; return nil })
	upgraded := make(chan *websocket.Conn, 1)
	web := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if c, err := new(websocket.Upgrader).Upgrade(w, r, nil); err == nil {
			upgraded <- c
		}
	}))
	defer web.Close()
	f := &flow{dial: func(ctx context.Context, path string) (*websocket.Conn, error) {
		c, _, err := websocket.DefaultDialer.DialContext(ctx, "ws"+strings.TrimPrefix(web.URL, "http")+path, nil)
		return c, err
	}}
	done := make(chan error, 1)
	go func() { done <- h.connection(context.Background(), f) }()
	c := next(t, upgraded)
	defer c.Close()
	next(t, h.flowChanged)
	if err := c.WriteMessage(websocket.TextMessage, []byte(`{"type":"ping"}`)); err != nil {
		t.Fatal(err)
	}
	if _, m, err := c.ReadMessage(); err != nil || string(m) != `{"type":"pong"}` {
		t.Fatal(string(m), err)
	}
	if len(h.flowChanged) != 0 {
		t.Error("a ping is no change")
	}
	if err := c.WriteMessage(websocket.TextMessage, []byte(`{"title":"x"}`)); err != nil {
		t.Fatal(err)
	}
	next(t, h.flowChanged)
	_ = c.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""))
	if err := next(t, done); err != nil {
		t.Error(err)
	}
}

// ---- The desktop's notifications ----

// fakeBus is a session bus with a notification server.
type fakeBus struct {
	server string
	able   []string
	last   uint32
	calls  chan []any
	dead   bool
}

func (b *fakeBus) call(_ context.Context, server, method string, out []any, args ...any) error {
	switch method {
	case notifyServer + ".GetCapabilities":
		*out[0].(*[]string) = b.able
	case "org.freedesktop.DBus.GetNameOwner":
		*out[0].(*string) = b.server
	case notifyServer + ".Notify":
		b.last++
		*out[0].(*uint32) = b.last
		b.calls <- append([]any{server, "Notify"}, args...)
	case notifyServer + ".CloseNotification":
		b.calls <- append([]any{server, "Close"}, args...)
	}
	return nil
}
func (b *fakeBus) alive() bool { return !b.dead }
func (b *fakeBus) close()      {}

func TestDesktopNotifications(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	bus := &fakeBus{server: ":1.5", able: []string{"actions", "body-markup"}, calls: make(chan []any, 10)}
	signals, events := make(chan *dbus.Signal), make(chan ToastEvent, 10)
	n := newNotifier(ctx, func(func()) {}, func(e ToastEvent) { events <- e }).(*notifier)
	var connectErr error
	n.connect = func(context.Context) (caller, <-chan *dbus.Signal, error) { return bus, signals, connectErr }
	done := make(chan struct{})
	go func() { defer close(done); n.run(ctx) }()

	n.Show(requestToast(frame("<1>"), nil))
	call := next(t, bus.calls)
	if call[0] != ":1.5" || call[3] != uint32(0) || call[9] != int32(0) || len(call[7].([]string)) != 6 {
		t.Fatal(call)
	}
	odd := frame("2")
	odd.Argv = []string{"<b>"}
	n.Show(requestToast(odd, nil))
	if call = next(t, bus.calls); !strings.Contains(call[6].(string), "&lt;b&gt;") {
		t.Fatal(call)
	}
	n.Show(requestToast(odd, nil)) // in place of the earlier one
	if call = next(t, bus.calls); call[3] != uint32(2) {
		t.Fatal(call)
	}
	signal := func(sender, member string, body ...any) {
		signals <- &dbus.Signal{Sender: sender, Path: notifyPath, Name: notifyServer + "." + member, Body: body}
	}
	signal(":1.66", "ActionInvoked", uint32(1), "approve") // not the server
	signal(":1.5", "ActionInvoked", uint32(9), "approve")  // not ours
	signal(":1.5", "ActionInvoked", "1", "approve")
	signal(":1.5", "NotificationClosed", uint32(3), uint32(2)) // closed is not answered
	signal(":1.5", "ActionInvoked", uint32(3), "approve")
	signal(":1.5", "ActionInvoked", uint32(1), "approve")
	signal(":1.5", "ActionInvoked", uint32(1), "approve") // once
	if e := next(t, events); e != (ToastEvent{key("<1>"), "approve"}) {
		t.Fatal(e)
	}
	if call = next(t, bus.calls); call[1] != "Close" || call[2] != uint32(1) {
		t.Fatal(call)
	}
	// A server without buttons.
	n.commands.put(func(context.Context) { bus.able = nil })
	n.Show(summaryToast(2))
	if e := next(t, events); e != (ToastEvent{Key: Key{Kind: KeySummary}}) {
		t.Fatal(e)
	}
	next(t, bus.calls)
	n.Close(Key{Kind: KeySummary})
	if call = next(t, bus.calls); call[1] != "Close" || call[2] != uint32(4) {
		t.Fatal(call)
	}
	// No bus at all.
	n.commands.put(func(context.Context) { bus.dead, connectErr = true, errors.New("none") })
	n.Show(requestToast(frame("3"), nil))
	if e := next(t, events); e != (ToastEvent{Key: key("3")}) {
		t.Fatal(e)
	}
	if len(events) != 0 {
		t.Error(<-events)
	}
	cancel()
	<-done

	quiet, loud := hints(true, true), hints(true, false)
	if _, ok := quiet["suppress-sound"]; !ok || len(quiet) != 3 {
		t.Error(quiet)
	}
	if _, ok := loud["sound-name"]; !ok || len(loud) != 3 {
		t.Error(loud)
	}
}
