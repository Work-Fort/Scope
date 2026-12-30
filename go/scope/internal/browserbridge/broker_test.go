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
)

const patience = 10 * time.Second

// client is the agent's side of a stream.
type client struct {
	t      *testing.T
	conn   net.Conn
	hello  BrowserBridgeHello
	served chan error
	// chunks are the screenshot chunks that came before the last result.
	chunks []*ScreenshotChunk
}

func connect(t *testing.T, s *Session) *client {
	t.Helper()
	ours, theirs := net.Pipe()
	c := &client{t: t, conn: ours, served: make(chan error, 1)}
	go func() { c.served <- s.Serve(context.Background(), theirs) }()
	t.Cleanup(func() { ours.Close() })
	// The hello comes first, and unasked.
	m := c.read()
	if m.Hello == nil {
		t.Fatalf("the first message is %+v, not the hello", m)
	}
	c.hello = *m.Hello
	return c
}

func (c *client) read() ServerMessage {
	c.t.Helper()
	_ = c.conn.SetReadDeadline(time.Now().Add(3 * patience))
	b, err := ReadFrame(c.conn, MaxFrameBytes)
	if err != nil {
		c.t.Fatal("no message:", err)
	}
	m, err := (JSONCodec{}).DecodeServer(b)
	if err != nil {
		c.t.Fatal(err)
	}
	return m
}

func (c *client) write(m ClientMessage) {
	c.t.Helper()
	b, err := (JSONCodec{}).EncodeClient(m)
	if err == nil {
		err = WriteFrame(c.conn, b, MaxFrameBytes)
	}
	if err != nil {
		c.t.Fatal(err)
	}
}

func (c *client) ask(id string, r ActionRequest) {
	c.t.Helper()
	r.RequestID, r.SessionGeneration = id, c.hello.SessionGeneration
	c.write(ClientMessage{Action: &r})
}

func (c *client) result(id string, want ErrorCode) *ActionResult {
	c.t.Helper()
	c.chunks = nil
	for {
		m := c.read()
		if m.ScreenshotChunk != nil {
			c.chunks = append(c.chunks, m.ScreenshotChunk)
			continue
		}
		if m.Result == nil || m.Result.RequestID != id {
			c.t.Fatalf("got %+v (result %+v), want the result of %s", m, m.Result, id)
		}
		var got ErrorCode
		if m.Result.Error != nil {
			got = m.Result.Error.Code
		}
		if got != want {
			c.t.Fatalf("%s ended with %v, want %q", id, m.Result.Error, want)
		}
		return m.Result
	}
}

func (c *client) run(id string, r ActionRequest, want ErrorCode) *ActionResult {
	c.t.Helper()
	c.ask(id, r)
	return c.result(id, want)
}

func (c *client) cancel(id string) {
	c.t.Helper()
	c.write(ClientMessage{Cancel: &CancelRequest{TargetRequestID: id}})
}

func (c *client) outcome(id string, want CancelOutcome) {
	c.t.Helper()
	if m := c.read(); m.CancelResult == nil || *m.CancelResult != (CancelResult{id, want}) {
		c.t.Fatalf("got %+v, want %s for %s", m, want, id)
	}
}

// fakeTab does what a ref says: "hang" until it is cancelled, "stubborn" until it
// is let go and then succeeds, anything else at once.
type fakeTab struct {
	started chan string
	letGo   chan struct{}
	shot    []byte

	mu  sync.Mutex
	ran []string
}

func (f *fakeTab) origin(context.Context) string { return "https://vendor.example" }

func (f *fakeTab) perform(ctx context.Context, r *ActionRequest) (*ActionResult, error) {
	f.mu.Lock()
	f.ran = append(f.ran, r.RequestID)
	f.mu.Unlock()
	f.started <- r.RequestID
	switch {
	case r.Screenshot != nil:
		n := uint32(len(f.shot))
		return &ActionResult{Screenshot: &ScreenshotResult{MIMEType: "image/png", TotalBytes: n, Chunks: (n + MaxScreenshotChunkBytes - 1) / MaxScreenshotChunkBytes, data: f.shot}}, nil
	case r.Click != nil && r.Click.Ref == "hang":
		<-ctx.Done()
		return nil, ctx.Err()
	case r.Click != nil && r.Click.Ref == "stubborn":
		<-ctx.Done()
		<-f.letGo
	case r.Snapshot != nil:
		return &ActionResult{Snapshot: &SnapshotResult{Title: strings.Repeat("x", MaxFrameBytes)}}, nil
	}
	return &ActionResult{}, nil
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
	g, err := grants.Create(t.Context(), NewGrant{Origins: []string{"https://vendor.example"}})
	if err != nil {
		t.Fatal(err)
	}
	if g, err = grants.attach(t.Context(), g.ID); err != nil {
		t.Fatal(err)
	}
	tab := &fakeTab{started: make(chan string, 100), letGo: make(chan struct{})}
	return newSession(grants, g, JSONCodec{}, tab), tab
}

func click(ref string) ActionRequest { return ActionRequest{Click: &ClickAction{Ref: ref}} }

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

func TestHelloAndStaleGeneration(t *testing.T) {
	s, tab := fakeSession(t)
	c := connect(t, s)
	h := c.hello
	if h.ProtocolVersion != ProtocolVersion || h.SessionGeneration != 1 || h.MaxFrameBytes != MaxFrameBytes ||
		h.MaxScreenshotChunkBytes != MaxScreenshotChunkBytes || h.TargetOrigin != "https://vendor.example" || len(h.Capabilities) != 10 {
		t.Errorf("hello: %+v", h)
	}
	for _, generation := range []uint64{0, 2} {
		c.write(ClientMessage{Action: &ActionRequest{RequestID: "stale", SessionGeneration: generation, Click: &ClickAction{Ref: "a"}}})
		c.result("stale", CodeStaleSession)
	}
	c.run("fresh", click("a"), "")
	if got := tab.history(); got != "fresh" {
		t.Errorf("ran %q", got)
	}
	// Unattended ordering has a permission of its own.
	if err := s.grants.SetOrdering(t.Context(), s.GrantID, UntilRevoked()); err != nil {
		t.Fatal(err)
	}
	if caps := connect(t, s).hello.Capabilities; caps[len(caps)-1] != CapUnattendedOrdering {
		t.Errorf("capabilities: %v", caps)
	}
}

func TestCancelOutcomes(t *testing.T) {
	s, tab := fakeSession(t)
	c := connect(t, s)
	c.run("done", click("a"), "")
	tab.wait(t, "done")
	c.ask("flying", click("hang"))
	tab.wait(t, "flying")
	c.ask("waiting", click("a"))

	c.cancel("waiting")
	if e := c.result("waiting", CodeCancelled).Error; e.MayHaveExecuted {
		t.Error("a queued action may have executed")
	}
	c.outcome("waiting", CancelledBeforeExecution)

	c.cancel("flying")
	if e := c.result("flying", CodeCancelled).Error; !e.MayHaveExecuted {
		t.Error("an action in flight can't have executed")
	}
	c.outcome("flying", CancelledInFlight)

	c.cancel("done")
	c.outcome("done", AlreadyCompleted)
	c.cancel("unknown")
	c.outcome("unknown", CancelNotFound)
	// The truth doesn't change with time.
	c.cancel("waiting")
	c.outcome("waiting", CancelledBeforeExecution)
	c.cancel("flying")
	c.outcome("flying", CancelledInFlight)

	// An action that was done before the cancel reached it was done.
	c.ask("stubborn", click("stubborn"))
	tab.wait(t, "stubborn")
	c.cancel("stubborn")
	close(tab.letGo)
	c.result("stubborn", "")
	c.outcome("stubborn", AlreadyCompleted)

	if got := tab.history(); got != "done flying stubborn" {
		t.Errorf("ran %q", got)
	}
}

func TestStopAndResume(t *testing.T) {
	s, tab := fakeSession(t)
	c := connect(t, s)
	c.run("done", click("a"), "")
	tab.wait(t, "done")
	c.ask("flying", click("hang"))
	tab.wait(t, "flying")
	c.ask("one", click("a"))
	c.ask("two", click("a"))
	c.cancel("unknown") // once this is answered, both are queued
	c.outcome("unknown", CancelNotFound)

	start := time.Now()
	s.Stop()
	got := map[string]bool{}
	for range 3 {
		r := c.read().Result
		if r == nil || r.Error == nil || r.Error.Code != CodeCancelled || r.Error.MayHaveExecuted != (r.RequestID == "flying") {
			t.Fatalf("result %+v", r)
		}
		got[r.RequestID] = true
	}
	if len(got) != 3 || time.Since(start) > time.Second {
		t.Errorf("stopped %v in %s", got, time.Since(start))
	}
	c.cancel("done")
	c.outcome("done", AlreadyCompleted)
	c.run("later", click("a"), CodeStopped)
	s.Resume()
	c.run("later", click("a"), "")
	if got := tab.history(); got != "done flying later" {
		t.Errorf("ran %q", got)
	}
}

func TestNothingIsReplayedAfterReconnect(t *testing.T) {
	s, tab := fakeSession(t)
	c := connect(t, s)
	c.ask("flying", click("hang"))
	tab.wait(t, "flying")
	c.ask("waiting", click("a"))
	c.cancel("unknown")
	c.outcome("unknown", CancelNotFound)
	c.conn.Close()
	if err := <-c.served; err != nil {
		t.Error("the stream ended with", err)
	}

	c = connect(t, s)
	if c.hello.SessionGeneration != 1 {
		t.Error("the tab is the same, but the generation is", c.hello.SessionGeneration)
	}
	c.run("new", click("a"), "")
	c.run("waiting", click("a"), CodeDuplicateRequest)
	c.run("flying", click("a"), CodeDuplicateRequest)
	c.cancel("waiting")
	c.outcome("waiting", CancelledBeforeExecution)
	c.cancel("flying")
	c.outcome("flying", CancelledInFlight)
	if got := tab.history(); got != "flying new" {
		t.Errorf("ran %q", got)
	}

	// A new stream takes over from one that hangs.
	tab.wait(t, "new")
	c.ask("old", click("hang"))
	tab.wait(t, "old")
	next := connect(t, s)
	c.result("old", CodeCancelled)
	next.run("next", click("a"), "")
}

func TestScreenshotChunks(t *testing.T) {
	s, tab := fakeSession(t)
	c := connect(t, s)
	for _, size := range []int{1, MaxScreenshotChunkBytes, 2*MaxScreenshotChunkBytes + 7} {
		tab.shot = bytes.Repeat([]byte{0xfb}, size)
		tab.shot[size-1] = 1
		id := "shot" + strings.Repeat("+", size%5)
		r := c.run(id, ActionRequest{Screenshot: &ScreenshotAction{}}, "")
		var data []byte
		for i, chunk := range c.chunks {
			if len(chunk.Data) > MaxScreenshotChunkBytes || int(chunk.Index) != i || int(chunk.Offset) != len(data) ||
				int(chunk.TotalBytes) != size || chunk.RequestID != id || chunk.SessionGeneration != 1 || chunk.Last != (i == len(c.chunks)-1) {
				t.Errorf("%d bytes: chunk %d has %d bytes at %d", size, i, len(chunk.Data), chunk.Offset)
			}
			data = append(data, chunk.Data...)
		}
		if !bytes.Equal(data, tab.shot) || int(r.Screenshot.Chunks) != len(c.chunks) || int(r.Screenshot.TotalBytes) != size {
			t.Errorf("%d bytes: got %d in %d chunks, %+v", size, len(data), len(c.chunks), r.Screenshot)
		}
	}
}

func TestBadInput(t *testing.T) {
	s, tab := fakeSession(t)
	c := connect(t, s)
	if err := WriteFrame(c.conn, []byte(`{"action":{"request_id":"x","session_generation":1,"cdp":"Browser.close"}}`), MaxFrameBytes); err != nil {
		t.Fatal(err)
	}
	if m := c.read(); m.Error == nil || m.Error.Code != CodeInvalidRequest {
		t.Errorf("got %+v", m)
	}
	c.run("two", ActionRequest{Click: &ClickAction{}, Snapshot: &SnapshotAction{}}, CodeInvalidRequest)
	// A result that is too large becomes an error, and the stream goes on.
	c.run("large", ActionRequest{Snapshot: &SnapshotAction{}}, CodeTooLarge)

	c.ask("hang", click("hang"))
	tab.wait(t, "large")
	tab.wait(t, "hang")
	for range maxQueue {
		c.ask("q"+newID(""), click("a"))
	}
	c.run("full", click("a"), CodeQueueFull)

	if _, err := c.conn.Write([]byte{0xff, 0, 0, 0}); err != nil {
		t.Fatal(err)
	}
	if m := c.read(); m.Error == nil || m.Error.Code != CodeFrameTooLarge {
		t.Errorf("got %+v", m)
	}
	if err := <-c.served; !errors.Is(err, ErrFrameTooLarge) {
		t.Error("the stream ended with", err)
	}
}

func TestSessionEnds(t *testing.T) {
	s, tab := fakeSession(t)
	c := connect(t, s)
	c.ask("flying", click("hang"))
	tab.wait(t, "flying")
	s.end(errTabClosed())
	c.result("flying", CodeTabClosed)
	if m := c.read(); m.Error == nil || m.Error.Code != CodeTabClosed {
		t.Errorf("got %+v", m)
	}
	if err := <-c.served; CodeOf(err) != CodeTabClosed {
		t.Error("the stream ended with", err)
	}
	ours, theirs := net.Pipe()
	defer ours.Close()
	if err := s.Serve(t.Context(), theirs); CodeOf(err) != CodeTabClosed {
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
	c.run("late", click("a"), CodeNotGranted)
	if got := tab.history(); got != "" {
		t.Errorf("ran %q", got)
	}
}
