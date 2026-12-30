// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

const patience = 10 * time.Second

func snapshot() *Request {
	return &Request{Action: &browserv1.BrowserBridgeRequest_Snapshot{Snapshot: &browserv1.BrowserSnapshotAction{}}}
}

func screenshot(a *browserv1.BrowserScreenshotAction) *Request {
	if a == nil {
		a = &browserv1.BrowserScreenshotAction{}
	}
	return &Request{Action: &browserv1.BrowserBridgeRequest_Screenshot{Screenshot: a}}
}

func navigate(url string) *Request {
	return &Request{Action: &browserv1.BrowserBridgeRequest_Navigate{Navigate: &browserv1.BrowserNavigateAction{Url: url}}}
}

func click(ref string) *Request {
	return &Request{Action: &browserv1.BrowserBridgeRequest_Click{Click: &browserv1.BrowserClickAction{ElementRef: ref}}}
}

func typeText(ref, text string) *Request {
	return &Request{Action: &browserv1.BrowserBridgeRequest_Type{Type: &browserv1.BrowserTypeAction{ElementRef: ref, Text: text}}}
}

func choose(ref string, values ...string) *Request {
	return &Request{Action: &browserv1.BrowserBridgeRequest_Select{Select: &browserv1.BrowserSelectAction{ElementRef: ref, Values: values}}}
}

func upload(ref, file string) *Request {
	return &Request{Action: &browserv1.BrowserBridgeRequest_UploadApprovedFile{
		UploadApprovedFile: &browserv1.BrowserUploadApprovedFileAction{ElementRef: ref, FileId: file}}}
}

func waitText(text string) *Request {
	return &Request{Action: &browserv1.BrowserBridgeRequest_Wait{Wait: &browserv1.BrowserWaitAction{Until: &browserv1.BrowserWaitAction_VisibleText{VisibleText: text}}}}
}

func waitFor(ms uint32) *Request {
	return &Request{TimeoutMs: ms + 1000, Action: &browserv1.BrowserBridgeRequest_Wait{
		Wait: &browserv1.BrowserWaitAction{Until: &browserv1.BrowserWaitAction_DurationMs{DurationMs: ms}}}}
}

// client is the agent's side of a stream, with the real Client below it.
type client struct {
	*Client
	t       *testing.T
	conn    net.Conn
	served  chan error
	picture []byte // the last one
}

func connect(t *testing.T, s *Session) *client {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	served := make(chan error, 1)
	go func() {
		conn, err := l.Accept()
		if err == nil {
			err = s.Serve(context.Background(), conn)
		}
		served <- err
	}()
	conn, err := net.Dial("tcp", l.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	_ = conn.SetReadDeadline(time.Now().Add(3 * patience))
	c, err := Connect(conn)
	if err != nil {
		t.Fatal(err)
	}
	return &client{Client: c, t: t, conn: conn, served: served}
}

// write sends a request as it is.
func (c *client) write(r *Request) {
	c.t.Helper()
	if err := WriteMessage(c.conn, MaxRequestBytes, r); err != nil {
		c.t.Fatal(err)
	}
}

func (c *client) ask(id string, r *Request) {
	c.t.Helper()
	r.RequestId = id
	if err := c.Send(r); err != nil {
		c.t.Fatal(err)
	}
}

func (c *client) read() *Response {
	c.t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(3 * patience))
	r, err := c.Receive()
	if err != nil {
		c.t.Fatal("no answer:", err)
	}
	return r
}

func (c *client) result(id string, want ErrorCode) *Response {
	c.t.Helper()
	pictures := &Assembler{Request: &browserv1.BrowserScreenshotAction{}, MaxChunk: MaxScreenshotChunkBytes}
	for {
		r := c.read()
		if r.GetRequestId() != id {
			c.t.Fatalf("got %v, want the answer to %s", r, id)
		}
		if k := r.GetScreenshot(); k != nil {
			whole, err := pictures.Add(k)
			if err != nil {
				c.t.Fatal(err)
			}
			if !whole {
				continue
			}
			c.picture = pictures.data
		}
		if got := r.GetError().GetCode(); got != want {
			c.t.Fatalf("%s ended with %v, want %v", id, r.GetError(), want)
		}
		return r
	}
}

func (c *client) run(id string, r *Request, want ErrorCode) *Response {
	c.t.Helper()
	c.ask(id, r)
	return c.result(id, want)
}

func (c *client) capabilities() []Capability {
	c.t.Helper()
	id := newID("caps-")
	r := c.run(id, &Request{Action: &browserv1.BrowserBridgeRequest_GetCapabilities{GetCapabilities: &browserv1.BrowserGetCapabilitiesAction{}}}, 0)
	return r.GetCapabilities().GetCapabilities()
}

// cancel asks; outcome reads the answer.
func (c *client) cancel(target string) (id string) {
	c.t.Helper()
	id = newID("cancel-")
	c.ask(id, &Request{Action: &browserv1.BrowserBridgeRequest_Cancel{Cancel: &browserv1.BrowserCancelAction{TargetRequestId: target}}})
	return id
}

func (c *client) outcome(id string, want browserv1.BrowserCancelOutcome) {
	c.t.Helper()
	if got := c.result(id, 0).GetCancelResult(); got.GetOutcome() != want {
		c.t.Fatalf("got %v, want %v", got, want)
	}
}

// ends reads the last message of a session, and the end of the stream after it.
func (c *client) ends(want ErrorCode) {
	c.t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(3 * patience))
	if r, err := c.Receive(); CodeOf(err) != want {
		c.t.Fatalf("got %v, %v; want the end with %v", r, err, want)
	}
	c.eof()
}

func (c *client) eof() {
	c.t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(3 * patience))
	if r, err := c.Receive(); err != io.EOF {
		c.t.Fatalf("got %v, %v; want the end of the stream", r, err)
	}
	c.conn.Close()
}

// running waits until an action runs.
func running(t *testing.T, s *Session, id string) {
	t.Helper()
	for end := time.Now().Add(patience); time.Now().Before(end); time.Sleep(time.Millisecond) {
		s.mu.Lock()
		found := s.stream != nil && s.stream.running != nil && s.stream.running.id == id
		s.mu.Unlock()
		if found {
			return
		}
	}
	t.Fatalf("%s does not run", id)
}

// fakeTab does what a ref says: "hang" until it is cancelled, "stubborn" until it
// is let go, whatever ctx says, anything else at once.
type fakeTab struct {
	started chan string
	letGo   chan struct{}
	shot    []byte

	mu  sync.Mutex
	ran []string
}

func (f *fakeTab) origin(context.Context) string { return "https://vendor.example" }

func (f *fakeTab) perform(ctx context.Context, r *Request) (*result, error) {
	f.mu.Lock()
	f.ran = append(f.ran, r.GetRequestId())
	f.mu.Unlock()
	f.started <- r.GetRequestId()
	switch {
	case r.GetScreenshot() != nil:
		return &result{picture: &picture{format: formatPNG, width: 1, height: 1, data: f.shot}}, nil
	case r.GetClick().GetElementRef() == "hang":
		<-ctx.Done()
		return nil, ctx.Err()
	case r.GetClick().GetElementRef() == "stubborn":
		<-f.letGo
	}
	return &result{}, nil
}

func (f *fakeTab) history() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return strings.Join(f.ran, " ")
}

type memory struct{ saved []Grant }

func (m *memory) Load(context.Context) ([]Grant, error)   { return m.saved, nil }
func (m *memory) Save(_ context.Context, g []Grant) error { m.saved = g; return nil }

func fakeSession(t *testing.T) (*Session, *fakeTab) {
	t.Helper()
	grants, err := OpenGrants(t.Context(), &memory{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	g, err := grants.Create(t.Context(), NewGrant{Origins: []string{"https://vendor.example"}, Control: UntilRevoked()})
	if err != nil {
		t.Fatal(err)
	}
	tab := &fakeTab{started: make(chan string, 1000), letGo: make(chan struct{})}
	return newSession(grants, g.ID, tab), tab
}

func (f *fakeTab) wait(t *testing.T, id string) {
	t.Helper()
	select {
	case got := <-f.started:
		if got != id {
			t.Fatalf("%s runs, not %s", got, id)
		}
	case <-time.After(patience):
		t.Fatalf("%s did not run", id)
	}
}

func TestHello(t *testing.T) {
	s, _ := fakeSession(t)
	c := connect(t, s)
	if c.Hello.GetSessionGeneration() != 1 || c.Hello.GetTargetOrigin() != "https://vendor.example" || len(c.Hello.GetCapabilities().GetCapabilities()) != 9 ||
		c.Limits != (Limits{MaxRequestBytes, MaxResponseBytes, MaxScreenshotChunkBytes}) {
		t.Errorf("hello: %v, limits %v", c.Hello, c.Limits)
	}
	// Every stream has a greater generation, also after a restart.
	if g := connect(t, s).Hello.GetSessionGeneration(); g != 2 {
		t.Error("the second generation is", g)
	}
	grants, err := OpenGrants(t.Context(), s.grants.storage, nil)
	if err != nil {
		t.Fatal(err)
	}
	if g := connect(t, newSession(grants, s.GrantID, s.tab)).Hello.GetSessionGeneration(); g != 3 {
		t.Error("the generation after a restart is", g)
	}
}

// What an action does after its cancel isn't reported, but the tab stays busy
// until it ends.
func TestCancelOfAnActionThatGoesOn(t *testing.T) {
	s, tab := fakeSession(t)
	c := connect(t, s)
	c.ask("stubborn", click("stubborn"))
	tab.wait(t, "stubborn")
	c.ask("next", click("a"))
	id := c.cancel("stubborn")
	if c.result("stubborn", CodeCancelled).GetError().GetNotExecuted() {
		t.Error("an action in flight is said to have done nothing")
	}
	c.outcome(id, CancelledInFlight)
	if got := tab.history(); got != "stubborn" {
		t.Errorf("ran %q", got)
	}
	close(tab.letGo)
	c.result("next", 0)
}

func TestTimeout(t *testing.T) {
	s, _ := fakeSession(t)
	c := connect(t, s)
	r := click("hang")
	r.TimeoutMs = 20
	if c.run("slow", r, CodeTimeout).GetError().GetNotExecuted() {
		t.Error("an action that timed out is said to have done nothing")
	}
	c.run("next", click("a"), 0)
}

func TestNewStreamTakesOver(t *testing.T) {
	s, tab := fakeSession(t)
	old := connect(t, s)
	old.ask("flying", click("hang"))
	tab.wait(t, "flying")
	old.ask("waiting", click("a"))
	old.capabilities()
	next := connect(t, s)
	old.result("flying", CodeCancelled)
	old.result("waiting", CodeCancelled)
	old.ends(CodeCancelled)
	next.outcome(next.cancel("flying"), CancelNotFound)
	next.run("flying", click("a"), 0) // a new session, so the ID is free
	if got := tab.history(); got != "flying flying" {
		t.Errorf("ran %q", got)
	}
}

func TestScreenshotChunks(t *testing.T) {
	s, tab := fakeSession(t)
	c := connect(t, s)
	for _, size := range []int{1, MaxScreenshotChunkBytes, 2*MaxScreenshotChunkBytes + 7, MaxScreenshotBytes} {
		tab.shot = bytes.Repeat([]byte{0xfb}, size)
		tab.shot[size-1] = 1
		c.run(newID("shot"), screenshot(nil), 0)
		if !bytes.Equal(c.picture, tab.shot) {
			t.Errorf("%d bytes: got %d", size, len(c.picture))
		}
	}
}

func TestBrokenProtocolEndsTheSession(t *testing.T) {
	for name, tc := range map[string]struct {
		send []byte
		code ErrorCode
		err  error
	}{
		"too large": {[]byte{0, 4, 0, 1}, CodeFrameTooLarge, nil},
		"empty":     {[]byte{0, 0, 0, 0}, CodeInvalidRequest, nil},
		"malformed": {[]byte{0, 0, 0, 1, 0xff}, CodeInvalidRequest, nil},
	} {
		t.Run(name, func(t *testing.T) {
			s, tab := fakeSession(t)
			c := connect(t, s)
			c.ask("flying", click("hang"))
			tab.wait(t, "flying")
			if _, err := c.conn.Write(tc.send); err != nil {
				t.Fatal(err)
			}
			c.ends(tc.code)
			if err := within(t, "the stream", c.served); CodeOf(err) != tc.code {
				t.Error("the stream ended with", err)
			}
		})
	}
	// The largest request there can be is fine.
	s, _ := fakeSession(t)
	c := connect(t, s)
	c.run("large", typeText("a", strings.Repeat("x", MaxRequestBytes-100)), 0)
}

// A client that sends without reading must not hold up Stop.
func TestStopWithASlowReader(t *testing.T) {
	s, tab := fakeSession(t)
	tab.shot = make([]byte, MaxScreenshotBytes)
	c := connect(t, s)
	c.ask("shot", screenshot(nil))
	c.ask("next", click("hang"))
	tab.wait(t, "shot")
	start := time.Now()
	s.Stop()
	if d := time.Since(start); d > time.Second {
		t.Error("Stop took", d)
	}
	c.conn.Close() // else it has flushTime for what it was sent
	within(t, "the stream", c.served)
	if got := tab.history(); got != "shot" {
		t.Errorf("ran %q", got)
	}
}

// The ledger never forgets an ID, so a full one ends the stream: after what was
// accepted, and under the same grant.
func TestFullLedgerDrains(t *testing.T) {
	s, tab := fakeSession(t)
	s.maxLedger = 4
	c := connect(t, s)
	c.run("first", click("a"), 0)
	c.run("second", click("a"), 0)
	c.ask("flying", click("hang"))
	c.ask("waiting", click("a"))
	running(t, s, "flying")
	for _, id := range []string{"refused", "refused", "other"} {
		if e := c.run(id, click("a"), CodeQueueFull).GetError(); !e.GetNotExecuted() {
			t.Error("a refused action may have done something")
		}
	}
	// While it drains, everything but new actions works.
	c.capabilities()
	c.outcome(c.cancel("first"), AlreadyCompleted)
	id := c.cancel("flying")
	c.result("flying", CodeCancelled)
	c.outcome(id, CancelledInFlight)
	c.result("waiting", 0)
	c.eof()
	if err := within(t, "the stream", c.served); err != nil {
		t.Error("the stream ended with", err)
	}

	next := connect(t, s)
	if g := next.Hello.GetSessionGeneration(); g != 2 {
		t.Error("the next generation is", g)
	}
	next.run("refused", click("a"), 0)
	if got := tab.history(); got != "first second flying waiting refused" {
		t.Errorf("ran %q", got)
	}

	// The first ID is still known when the ledger is full.
	c = connect(t, s)
	for _, id := range []string{"1", "2", "3", "4"} {
		c.run(id, click("a"), 0)
	}
	c.ask("1", click("a"))
	c.ends(CodeInvalidRequest)

	// Stop works while a stream drains.
	c = connect(t, s)
	c.run("1", click("a"), 0)
	c.run("2", click("a"), 0)
	c.run("3", click("a"), 0)
	c.ask("4", click("hang"))
	running(t, s, "4")
	c.run("5", click("a"), CodeQueueFull)
	s.Stop()
	c.result("4", CodeCancelled)
	c.ends(CodeCancelled)
}

func TestSessionEnds(t *testing.T) {
	s, tab := fakeSession(t)
	c := connect(t, s)
	c.ask("flying", click("hang"))
	tab.wait(t, "flying")
	s.end(errTabClosed())
	c.result("flying", CodeTargetClosed)
	c.ends(CodeTargetClosed)
	if err := within(t, "the stream", c.served); CodeOf(err) != CodeTargetClosed {
		t.Error("the stream ended with", err)
	}
	ours, theirs := net.Pipe()
	defer ours.Close()
	if err := s.Serve(t.Context(), theirs); CodeOf(err) != CodeTargetClosed {
		t.Error("a session that has ended served:", err)
	}
	if _, err := ours.Read(make([]byte, 1)); err != io.EOF {
		t.Error("the stream is open:", err)
	}
}

func TestExpiredGrant(t *testing.T) {
	s, tab := fakeSession(t)
	c := connect(t, s)
	if err := s.grants.SetControl(t.Context(), s.GrantID, UntilTime(time.Now().Add(-time.Second))); err != nil {
		t.Fatal(err)
	}
	c.run("late", click("a"), CodeCapabilityDenied)
	if caps := c.capabilities(); len(caps) != 0 {
		t.Error("still allowed:", caps)
	}
	if got := tab.history(); got != "" {
		t.Errorf("ran %q", got)
	}
}

func TestClientCancelsWhenItsContextEnds(t *testing.T) {
	s, tab := fakeSession(t)
	c := connect(t, s)
	ctx, cancel := context.WithCancel(t.Context())
	go func() {
		<-tab.started
		cancel()
	}()
	r := click("hang")
	r.RequestId = "mine"
	a, err := c.Do(ctx, r)
	if err != nil {
		t.Fatal(err)
	}
	if a.Response.GetError().GetCode() != CodeCancelled || a.Cancel.GetOutcome() != CancelledInFlight {
		t.Errorf("got %v and %v", a.Response, a.Cancel)
	}
	// And it sends nothing again when the answer is lost.
	r = click("hang")
	r.RequestId = "lost"
	go func() {
		<-tab.started
		s.mu.Lock()
		s.stream.cancel()
		s.mu.Unlock()
	}()
	if _, err := c.Do(t.Context(), r); !errors.Is(err, ErrLost) {
		t.Error("got", err)
	}
	if got := tab.history(); got != "mine lost" {
		t.Errorf("ran %q", got)
	}
}
