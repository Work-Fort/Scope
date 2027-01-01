// SPDX-License-Identifier: Apache-2.0

package nativemessaging

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire"
)

const shop, pay = "https://shop.example", "https://pay.example"

var shopPolicy = Policy{
	Capabilities:    Capabilities{wire.BrowserCapabilityClick, wire.BrowserCapabilityUploadApproved},
	ApprovedOrigins: []string{shop},
	Files:           []ApprovedFile{{FileID: "bf_1", Origins: []string{shop}}},
}

// recorder writes down every event.
type recorder chan string

func (r recorder) add(format string, a ...any) { r <- fmt.Sprintf(format, a...) }

func (r recorder) Shared(s Share) { r.add("shared %s %s", s.ShareID, s.TargetOrigin) }
func (r recorder) SessionReady(id string, g uint64, origin string) {
	r.add("ready %s %d %q", id, g, origin)
}
func (r recorder) Response(g uint64, m *wire.BrowserResponse) {
	r.add("response %d %q %T %s", g, m.GetRequestId(), m.GetResult(), m.GetError().GetCode())
}
func (r recorder) Blocked(b Blocked)                 { r.add("blocked %s %s %s", b.BlockID, b.Kind, b.Origin) }
func (r recorder) TabTitle(id, title, origin string) { r.add("title %s %q %s", id, title, origin) }
func (r recorder) OpenDeviceAccess(id string)        { r.add("open access %s", id) }
func (r recorder) ShareFiles(id string)              { r.add("share files %s", id) }
func (r recorder) BlockGone(_, id string)            { r.add("block gone %s", id) }
func (r recorder) ShareEnded(id string, e EndReason) { r.add("share ended %s %s", id, e) }
func (r recorder) SessionEnded(id string, g uint64, e EndReason) {
	r.add("session ended %s %d %s", id, g, e)
}

type filesFunc func(ctx context.Context, fileID, origin string) (*File, error)

func (f filesFunc) Open(ctx context.Context, fileID, origin string) (*File, error) {
	return f(ctx, fileID, origin)
}

func fileOf(content []byte) filesFunc {
	return func(context.Context, string, string) (*File, error) {
		return &File{Name: "photo.png", MIMEType: "image/png", Size: int64(len(content)), Content: io.NopCloser(bytes.NewReader(content))}, nil
	}
}

// extension is the other end of a running bridge.
type extension struct {
	t      *testing.T
	bridge *Bridge
	events recorder
	out    io.WriteCloser
	got    chan string // what the host sent
	stop   context.CancelFunc
	result chan error
}

func connect(t *testing.T, files Files, hello time.Duration) *extension {
	t.Helper()
	if files == nil {
		files = filesFunc(func(context.Context, string, string) (*File, error) { return nil, ErrFileNotApproved })
	}
	in, out := io.Pipe()
	back, hostOut := io.Pipe()
	ctx, stop := context.WithCancel(context.Background())
	x := &extension{t: t, events: make(recorder, 100), out: out, got: make(chan string, 200), stop: stop, result: make(chan error, 1)}
	x.bridge = NewBridge(in, hostOut, x.events, files)
	x.bridge.hello = hello
	go func() { x.result <- x.bridge.Run(ctx) }()
	go func() {
		defer close(x.got)
		for {
			b, err := ReadFrame(back, MaxToExtension)
			if err != nil {
				return
			}
			if _, err := DecodeHost(b); err != nil {
				t.Errorf("the host sent %.200s: %v", b, err)
			}
			x.got <- string(b)
		}
	}()
	t.Cleanup(func() { stop(); out.Close() })
	x.host(`{"hello":{"protocol_version":1}}`)
	return x
}

func (x *extension) say(message string) {
	x.t.Helper()
	if _, err := x.out.Write(frameOf(message)); err != nil {
		x.t.Fatalf("%s: %v", message, err)
	}
}

func next[T any](t *testing.T, c <-chan T, what string) (v T) {
	t.Helper()
	select {
	case v = <-c:
	case <-time.After(10 * time.Second):
		t.Fatalf("no %s", what)
	}
	return v
}

// host expects these messages of the host.
func (x *extension) host(want ...string) {
	x.t.Helper()
	for _, w := range want {
		if got := next(x.t, x.got, w); got == "" || !same(x.t, []byte(got), []byte(w)) {
			x.t.Fatalf("the host sent %q, want %s", got, w)
		}
	}
}

func (x *extension) event(want ...string) {
	x.t.Helper()
	for _, w := range want {
		if got := next(x.t, x.events, w); got != w {
			x.t.Fatalf("event %q, want %q", got, w)
		}
	}
}

// end expects the end of the connection and nothing before it.
func (x *extension) end(want error) {
	x.t.Helper()
	if err := next(x.t, x.result, "end"); !errors.Is(err, want) {
		x.t.Errorf("ended with %v, want %v", err, want)
	}
	for m := range x.got {
		x.t.Errorf("the host also sent %s", m)
	}
	if len(x.events) > 0 {
		x.t.Errorf("another event: %s", <-x.events)
	}
}

func (x *extension) must(err error) {
	x.t.Helper()
	if err != nil {
		x.t.Fatal(err)
	}
}

func shared(t *testing.T, files Files) *extension {
	t.Helper()
	x := connect(t, files, time.Minute)
	x.say(`{"hello":{"protocol_version":1,"extension_version":"0.1.0"}}`)
	x.say(`{"share":{"share_id":"s1","target_origin":"https://shop.example"}}`)
	x.event("shared s1 " + shop)
	return x
}

func inSession(t *testing.T, files Files) *extension {
	t.Helper()
	x := shared(t, files)
	x.must(x.bridge.StartSession("s1", 7, "Ada", shopPolicy))
	x.host(`{"session_start":{"share_id":"s1","session_generation":"7","agent_name":"Ada","policy":{
		"capabilities":["BROWSER_CAPABILITY_CLICK","BROWSER_CAPABILITY_UPLOAD_APPROVED_FILE"],"approved_origins":["https://shop.example"],
		"files":[{"file_id":"bf_1","origins":["https://shop.example"]}]}}}`)
	x.say(`{"session_ready":{"share_id":"s1","session_generation":"7","target_origin":"https://shop.example"}}`)
	x.event(`ready s1 7 "https://shop.example"`)
	return x
}

func request(t *testing.T, body string) *wire.BrowserRequest {
	t.Helper()
	m, err := DecodeHost([]byte(`{"request":` + body + `}`))
	if err != nil {
		t.Fatal(err)
	}
	return m.(*Request).BrowserRequest
}

const click = `{"request_id":"r1","session_generation":"7","click":{"element_ref":"e1"}}`

func TestHandshake(t *testing.T) {
	t.Run("silence", func(t *testing.T) { connect(t, nil, 10*time.Millisecond).end(ErrNoHello) })
	t.Run("the time is Chrome's", func(t *testing.T) {
		if b := NewBridge(nil, nil, nil, nil); b.hello != 5*time.Second {
			t.Error(b.hello)
		}
	})
	t.Run("another version", func(t *testing.T) {
		x := connect(t, nil, time.Minute)
		x.say(`{"hello":{"protocol_version":2,"extension_version":"9"}}`)
		x.end(ErrVersion)
	})
	t.Run("a share first", func(t *testing.T) {
		x := connect(t, nil, time.Minute)
		x.say(`{"share":{"share_id":"s1","target_origin":"https://shop.example"}}`)
		x.end(ErrProtocol)
	})
	t.Run("hello twice", func(t *testing.T) {
		x := connect(t, nil, time.Minute)
		x.say(`{"hello":{"protocol_version":1,"extension_version":"1"}}`)
		x.say(`{"hello":{"protocol_version":1,"extension_version":"1"}}`)
		x.end(ErrProtocol)
	})
	t.Run("gone before hello", func(t *testing.T) {
		x := connect(t, nil, time.Minute)
		x.out.Close()
		x.end(io.EOF)
	})
	t.Run("time doesn't count after hello", func(t *testing.T) {
		x := connect(t, nil, 50*time.Millisecond)
		x.say(`{"hello":{"protocol_version":1,"extension_version":"1"}}`)
		time.Sleep(100 * time.Millisecond)
		x.say(`{"share":{"share_id":"s1","target_origin":"https://shop.example"}}`)
		x.event("shared s1 " + shop)
	})
}

func TestSessionRoundTrip(t *testing.T) {
	x := shared(t, nil)
	if err := x.bridge.Request(7, request(t, click)); !errors.Is(err, ErrNoSession) {
		t.Errorf("without a session: %v", err)
	}
	x.must(x.bridge.StartSession("s1", 7, "", Policy{}))
	x.host(`{"session_start":{"share_id":"s1","session_generation":"7","policy":{}}}`)
	if err := x.bridge.Request(7, request(t, click)); !errors.Is(err, ErrNoSession) {
		t.Errorf("before it is ready: %v", err)
	}
	// The origin isn't approved, so the agent doesn't get it.
	x.say(`{"session_ready":{"share_id":"s1","session_generation":"7","target_origin":"https://shop.example"}}`)
	x.event(`ready s1 7 ""`)

	x.must(x.bridge.SetPolicy("s1", Policy{ApprovedOrigins: []string{shop}}))
	x.host(`{"policy":{"share_id":"s1","policy":{"approved_origins":["https://shop.example"]}}}`)
	x.must(x.bridge.Request(7, request(t, click)))
	x.host(`{"request":` + click + `}`)
	x.say(`{"response":{"request_id":"r1","session_generation":"7","action_ok":{"target_origin":"https://shop.example"}}}`)
	x.event(`response 7 "r1" *scopev1.BrowserBridgeResponse_ActionOk BROWSER_ERROR_CODE_UNSPECIFIED`)

	// The stream is lost, and is back with a greater generation.
	x.must(x.bridge.EndSession("s1", 7))
	x.host(`{"session_end":{"share_id":"s1","session_generation":"7"}}`)
	if err := x.bridge.EndSession("s1", 7); !errors.Is(err, ErrNoSession) {
		t.Errorf("ended twice: %v", err)
	}
	if err := x.bridge.StartSession("s1", 7, "", Policy{}); !errors.Is(err, ErrOldGeneration) {
		t.Errorf("the same generation: %v", err)
	}
	x.must(x.bridge.StartSession("s1", 8, "", shopPolicy))
	next(t, x.got, "session_start")
	// Late messages of the old session are for nobody.
	x.say(`{"session_ready":{"share_id":"s1","session_generation":"7","target_origin":""}}`)
	x.say(`{"response":{"request_id":"r1","session_generation":"7","action_ok":{}}}`)
	x.say(`{"session_ready":{"share_id":"s1","session_generation":"8","target_origin":"https://shop.example"}}`)
	x.event(`ready s1 8 "https://shop.example"`)

	x.must(x.bridge.EndShare("s1"))
	x.host(`{"share_end":{"share_id":"s1"}}`)
	if err := x.bridge.StartSession("s1", 9, "", Policy{}); !errors.Is(err, ErrNoShare) {
		t.Errorf("after the end: %v", err)
	}
	x.say(`{"share_ended":{"share_id":"s1","reason":"HOST_ENDED"}}`)
	x.event("share ended s1 HOST_ENDED")

	// The user can share again, but generations go on.
	x.say(`{"share":{"share_id":"s2","target_origin":"https://pay.example"}}`)
	x.event("shared s2 " + pay)
	if err := x.bridge.StartSession("s2", 8, "", Policy{}); !errors.Is(err, ErrOldGeneration) {
		t.Errorf("an old generation: %v", err)
	}
	x.out.Close()
	x.event("share ended s2 DISCONNECTED")
	x.end(nil)
}

func TestAShareStaysOnItsTab(t *testing.T) {
	x := inSession(t, nil)
	for _, err := range []error{x.bridge.StartSession("s2", 9, "", Policy{}), x.bridge.SetPolicy("s2", Policy{}), x.bridge.EndShare("s2"),
		x.bridge.EndSession("s2", 7), x.bridge.Decide("s2", "b", true)} {
		if !errors.Is(err, ErrNoShare) {
			t.Errorf("another share: %v", err)
		}
	}
	x.say(`{"share":{"share_id":"s2","target_origin":"https://pay.example"}}`)
	x.event("session ended s1 7 FAILED", "share ended s1 FAILED")
	x.end(ErrProtocol)

	x = shared(t, nil)
	x.say(`{"share_ended":{"share_id":"s0","reason":"USER_STOPPED"}}`) // not this one
	x.say(`{"share_ended":{"share_id":"s1","reason":"USER_STOPPED"}}`)
	x.event("share ended s1 USER_STOPPED")
	x.say(`{"share":{"share_id":"s1","target_origin":"https://shop.example"}}`)
	x.end(ErrProtocol)
}

func TestRequestsThatCanNotGo(t *testing.T) {
	x := inSession(t, nil)
	unknown := request(t, click)
	unknown.ProtoReflect().SetUnknown([]byte{0xf8, 0x07, 0x01})
	typing := func(text string) *wire.BrowserRequest {
		r := request(t, `{"request_id":"r1","session_generation":"7","type":{"element_ref":"e1"}}`)
		r.GetType().Text = text
		return r
	}
	for name, r := range map[string]*wire.BrowserRequest{
		"unknown field":             unknown,
		"over 256 KiB":              typing(strings.Repeat("x", MaxRequest)),
		"over 1 MiB, but only JSON": typing(strings.Repeat("\x01", MaxRequest-100)),
	} {
		if err := x.bridge.Request(7, r); !errors.Is(err, ErrInvalidRequest) {
			t.Errorf("%s: %v", name, err)
		}
	}
	x.must(x.bridge.Request(7, request(t, click))) // the connection is as before
	x.host(`{"request":` + click + `}`)
}

func TestBlockedAndDecision(t *testing.T) {
	x := inSession(t, nil)
	blocked := func(id, kind string) string {
		return `{"blocked":{"share_id":"s1","block_id":"` + id + `","kind":"` + kind + `","origin":"https://pay.example","url":"https://pay.example/checkout"}}`
	}
	x.say(blocked("b1", "NAVIGATION"))
	x.event("blocked b1 NAVIGATION " + pay)
	x.say(blocked("b2", "POPUP"))
	x.event("blocked b2 POPUP " + pay)
	x.say(`{"block_gone":{"share_id":"s1","block_id":"b1"}}`) // b2 took its place
	if err := x.bridge.Decide("s1", "b1", true); !errors.Is(err, ErrNoBlock) {
		t.Errorf("the older one: %v", err)
	}
	x.must(x.bridge.Decide("s1", "b2", true))
	x.host(`{"decision":{"share_id":"s1","block_id":"b2","approved":true}}`)
	if err := x.bridge.Decide("s1", "b2", false); !errors.Is(err, ErrNoBlock) {
		t.Errorf("twice: %v", err)
	}
	x.say(blocked("b3", "NAVIGATION"))
	x.event("blocked b3 NAVIGATION " + pay)
	x.must(x.bridge.Decide("s1", "b3", false))
	x.host(`{"decision":{"share_id":"s1","block_id":"b3","approved":false}}`)
	x.say(blocked("b4", "NAVIGATION"))
	x.say(`{"block_gone":{"share_id":"s1","block_id":"b4"}}`)
	x.event("blocked b4 NAVIGATION "+pay, "block gone b4")
	x.must(x.bridge.EndSession("s1", 7))
	x.host(`{"session_end":{"share_id":"s1","session_generation":"7"}}`)
	x.say(blocked("b5", "NAVIGATION")) // without a session: ignored
	x.say(`{"share_ended":{"share_id":"s1","reason":"TAB_CLOSED"}}`)
	x.event("share ended s1 TAB_CLOSED")
}

func TestAllowAnyOrigin(t *testing.T) {
	x := inSession(t, nil)
	blocked := func(share, id string) string {
		return `{"blocked":{"share_id":"` + share + `","block_id":"` + id + `","kind":"POPUP","origin":"https://pay.example","url":"https://pay.example/"}}`
	}
	x.say(blocked("s1", "b1"))
	x.event("blocked b1 POPUP " + pay)
	every := shopPolicy
	every.AllowAnyOrigin = true
	x.must(x.bridge.SetPolicy("s1", every))
	x.host(`{"policy":{"share_id":"s1","policy":{
		"capabilities":["BROWSER_CAPABILITY_CLICK","BROWSER_CAPABILITY_UPLOAD_APPROVED_FILE"],"approved_origins":["https://shop.example"],
		"files":[{"file_id":"bf_1","origins":["https://shop.example"]}],"allow_any_origin":true}}}`)
	if err := x.bridge.Decide("s1", "b1", true); !errors.Is(err, ErrNoBlock) {
		t.Errorf("it still waits: %v", err)
	}
	// Settled already, and one that was on its way: no events.
	x.say(`{"block_gone":{"share_id":"s1","block_id":"b1"}}`)
	x.say(blocked("s1", "b2"))
	x.say(`{"block_gone":{"share_id":"s1","block_id":"b2"}}`)

	// A file still goes only to its own website.
	x.must(x.bridge.Request(7, request(t, `{"request_id":"u1","session_generation":"7","upload_approved_file":{"element_ref":"e1","file_id":"bf_1"}}`)))
	next(t, x.got, "request")
	x.say(fileRequest("t1", "u1", "bf_1", pay))
	x.host(refused("t1", "ORIGIN_MISMATCH"))

	// In the next session the agent may know a website that is on no list.
	x.must(x.bridge.StartSession("s1", 8, "", every))
	next(t, x.got, "session_start")
	x.say(`{"session_ready":{"share_id":"s1","session_generation":"8","target_origin":"https://pay.example"}}`)
	x.event(`ready s1 8 "https://pay.example"`)

	// Another share has nothing of it.
	x.say(`{"share_ended":{"share_id":"s1","reason":"USER_STOPPED"}}`)
	x.event("session ended s1 8 USER_STOPPED", "share ended s1 USER_STOPPED")
	x.say(`{"share":{"share_id":"s2","target_origin":"https://shop.example"}}`)
	x.event("shared s2 " + shop)
	x.must(x.bridge.StartSession("s2", 9, "", shopPolicy))
	next(t, x.got, "session_start")
	x.say(`{"session_ready":{"share_id":"s2","session_generation":"9","target_origin":"https://pay.example"}}`)
	x.say(blocked("s2", "b3"))
	x.event(`ready s2 9 ""`, "blocked b3 POPUP "+pay)
}

func TestStopAndTabClose(t *testing.T) {
	for _, c := range []struct{ code, reason string }{{"CANCELLED", "USER_STOPPED"}, {"TARGET_CLOSED", "TAB_CLOSED"}} {
		x := inSession(t, nil)
		x.must(x.bridge.Request(7, request(t, click)))
		x.host(`{"request":` + click + `}`)
		x.say(`{"response":{"request_id":"r1","session_generation":"7","error":{"code":"BROWSER_ERROR_CODE_` + c.code + `"}}}`)
		x.say(`{"response":{"session_generation":"7","error":{"code":"BROWSER_ERROR_CODE_` + c.code + `"}}}`)
		x.say(`{"share_ended":{"share_id":"s1","reason":"` + c.reason + `"}}`)
		x.event(`response 7 "r1" *scopev1.BrowserBridgeResponse_Error BROWSER_ERROR_CODE_`+c.code,
			`response 7 "" *scopev1.BrowserBridgeResponse_Error BROWSER_ERROR_CODE_`+c.code,
			"session ended s1 7 "+c.reason, "share ended s1 "+c.reason)
		if err := x.bridge.Request(7, request(t, click)); !errors.Is(err, ErrNoSession) {
			t.Errorf("after the end: %v", err)
		}
		x.out.Close()
		x.end(nil)
	}
}

func TestASessionErrorLeavesTheShare(t *testing.T) {
	x := inSession(t, nil)
	x.say(`{"response":{"session_generation":"7","error":{"code":"BROWSER_ERROR_CODE_INVALID_REQUEST"}}}`)
	x.event(`response 7 "" *scopev1.BrowserBridgeResponse_Error BROWSER_ERROR_CODE_INVALID_REQUEST`, "session ended s1 7 FAILED")
	x.must(x.bridge.StartSession("s1", 8, "", Policy{}))
	x.host(`{"session_start":{"share_id":"s1","session_generation":"8","policy":{}}}`)
}

func TestTheConnectionEnds(t *testing.T) {
	x := inSession(t, nil)
	x.out.Close()
	x.event("session ended s1 7 DISCONNECTED", "share ended s1 DISCONNECTED")
	x.end(nil)
	if err := x.bridge.StartSession("s1", 8, "", Policy{}); !errors.Is(err, ErrNoShare) {
		t.Error(err)
	}

	x = inSession(t, nil)
	x.stop()
	x.event("session ended s1 7 DISCONNECTED", "share ended s1 DISCONNECTED")
	x.end(context.Canceled)

	for _, bad := range []string{`{"cdp":{"method":"Page.navigate"}}`, `{"file_cancel":{"transfer_id":"t","tab":1}}`, `not JSON`} {
		x = inSession(t, nil)
		x.say(bad)
		x.event("session ended s1 7 FAILED", "share ended s1 FAILED")
		x.end(ErrProtocol)
	}
	x = inSession(t, nil)
	x.out.Write([]byte{0xff, 0xff, 0xff, 0xff})
	x.event("session ended s1 7 FAILED", "share ended s1 FAILED")
	x.end(ErrFrameTooLarge)
}

const upload = `{"request_id":"u1","session_generation":"7","upload_approved_file":{"element_ref":"e1","file_id":"bf_1"}}`

func fileRequest(transfer, request, file, origin string) string {
	return `{"file_request":{"transfer_id":"` + transfer + `","request_id":"` + request + `","session_generation":"7","file_id":"` + file + `","origin":"` + origin + `"}}`
}

func refused(transfer, why string) string {
	return `{"file_refused":{"transfer_id":"` + transfer + `","code":"BROWSER_ERROR_CODE_FILE_` + why + `"}}`
}

// uploading is a session in which the agent has asked for an upload of bf_1.
func uploading(t *testing.T, files Files) *extension {
	t.Helper()
	x := inSession(t, files)
	x.must(x.bridge.Request(7, request(t, upload)))
	x.host(`{"request":` + upload + `}`)
	return x
}

func (x *extension) chunk() *FileChunk {
	x.t.Helper()
	b := next(x.t, x.got, "chunk")
	m, err := DecodeHost([]byte(b))
	c, ok := m.(*FileChunk)
	if !ok {
		x.t.Fatalf("%.100s, %v; want a chunk", b, err)
	}
	return c
}

func TestFileInChunks(t *testing.T) {
	for _, size := range []int{0, 1, MaxFileChunk, 2*MaxFileChunk + 5} {
		content := make([]byte, size)
		for i := range content {
			content[i] = byte(i / 251)
		}
		x := uploading(t, fileOf(content))
		x.say(fileRequest("t1", "u1", "bf_1", shop))
		var got []byte
		for n := 0; n == 0 || len(got) < size; n++ {
			c := x.chunk()
			if c.TransferID != "t1" || c.Name != "photo.png" || c.MIMEType != "image/png" || c.TotalBytes != int64(size) || c.Offset != int64(len(got)) {
				t.Fatalf("size %d: chunk %d of %s at %d", size, n, c.TransferID, c.Offset)
			}
			got = append(got, c.Data...)
		}
		if !bytes.Equal(got, content) {
			t.Errorf("size %d: other content", size)
		}
		x.out.Close()
		x.event("session ended s1 7 DISCONNECTED", "share ended s1 DISCONNECTED")
		x.end(nil)
	}
}

// zeros is a large file that takes no memory.
type zeros struct{}

func (zeros) Read(b []byte) (int, error) { clear(b); return len(b), nil }

// A file of any size, but never more of it at once than the browser can take.
func TestALargeFileWaitsForTheExtension(t *testing.T) {
	const size = MaxUnasked + 3*MaxFileChunk + 7
	x := uploading(t, filesFunc(func(context.Context, string, string) (*File, error) {
		return &File{Name: "video.mp4", Size: size, Content: io.NopCloser(io.LimitReader(zeros{}, size))}, nil
	}))
	x.say(fileRequest("t1", "u1", "bf_1", shop))
	var got, most int64
	for got < size {
		for got < min(most+FileWindow, size) {
			c := x.chunk()
			if c.Offset != got || c.TotalBytes != size {
				t.Fatalf("a chunk at %d of %d, want %d", c.Offset, c.TotalBytes, got)
			}
			got += int64(len(c.Data))
		}
		if most == 0 { // it waits now
			select {
			case m := <-x.got:
				t.Fatalf("after %d bytes the host also sent %.80s", got, m)
			case <-time.After(50 * time.Millisecond):
			}
		}
		most = got
		x.say(fmt.Sprintf(`{"file_received":{"transfer_id":"t1","offset":%d}}`, got))
	}
	// Late, and about nothing: both are fine.
	x.say(`{"file_received":{"transfer_id":"t9","offset":1}}`)
	x.out.Close()
	x.event("session ended s1 7 DISCONNECTED", "share ended s1 DISCONNECTED")
	x.end(nil)
}

func TestMoreReceivedThanSent(t *testing.T) {
	x := uploading(t, filesFunc(func(context.Context, string, string) (*File, error) {
		return &File{Name: "a", Size: 2 * MaxUnasked, Content: io.NopCloser(zeros{})}, nil
	}))
	x.say(fileRequest("t1", "u1", "bf_1", shop))
	x.chunk()
	x.say(fmt.Sprintf(`{"file_received":{"transfer_id":"t1","offset":%d}}`, MaxUnasked))
	x.event("session ended s1 7 FAILED", "share ended s1 FAILED")
}

// The user can ask for the window with files at any time, but only for the tab that is shared.
func TestShareFilesIsForTheSharedTab(t *testing.T) {
	x := shared(t, nil)
	x.say(`{"share_files":{"share_id":"s0"}}`)
	x.say(`{"share_files":{"share_id":"s1"}}`)
	x.event("share files s1")
	x.out.Close()
	x.event("share ended s1 DISCONNECTED")
}

// An extension from before it would end the connection.
func TestTheHostSaysWhatItTakesToAnExtensionThatKnowsIt(t *testing.T) {
	const wanted, offered = `{"tab_title_wanted":{}}`, `{"device_access_offered":{}}`
	for version, says := range map[string][]string{
		"0.1.0": nil, "0.1.0+build": nil, "0.1.0-tab_title": nil, "0.1.0+tab_title": {wanted},
		"0.1.0+open_device_access": {offered}, "0.1.0+tab_title.open_device_access": {wanted, offered},
	} {
		x := connect(t, nil, time.Minute)
		x.say(`{"hello":{"protocol_version":1,"extension_version":"` + version + `"}}`)
		x.say(`{"share":{"share_id":"s1","target_origin":"https://shop.example"}}`)
		for _, m := range says {
			x.host(m)
		}
		x.event("shared s1 " + shop)
		x.say(`{"tab_title":{"share_id":"s0","title":"Other","origin":""}}`)
		x.say(`{"tab_title":{"share_id":"s1","title":"Cart","origin":"https://shop.example"}}`)
		x.event(`title s1 "Cart" ` + shop)
		x.say(`{"open_device_access":{"share_id":"s0"}}`)
		x.say(`{"open_device_access":{"share_id":"s1"}}`)
		x.event("open access s1")
		x.must(x.bridge.EndShare("s1"))
		x.host(`{"share_end":{"share_id":"s1"}}`)
	}
}

// Every file of a folder under its own ID, also when several belong to one upload.
func TestFilesOfOneUpload(t *testing.T) {
	x := inSession(t, filesFunc(func(_ context.Context, id, _ string) (*File, error) {
		return &File{Name: id, Size: 1, Content: io.NopCloser(strings.NewReader("x"))}, nil
	}))
	x.must(x.bridge.SetPolicy("s1", Policy{Capabilities: shopPolicy.Capabilities, ApprovedOrigins: []string{shop},
		Files: []ApprovedFile{{FileID: "bfolder_1", Folder: true, AllowAnyOrigin: true}, {FileID: "bf_1", Origins: []string{shop}}}}))
	next(t, x.got, "policy")
	const several = `{"request_id":"u1","session_generation":"7","upload_approved_file":{"element_ref":"e1","file_ids":["bfolder_1.a","bf_1"]}}`
	x.must(x.bridge.Request(7, request(t, several)))
	next(t, x.got, "request")
	x.say(fileRequest("t1", "u1", "bfolder_1.a", pay))
	if c := x.chunk(); c.TransferID != "t1" || c.Name != "bfolder_1.a" {
		t.Errorf("%+v", c)
	}
	x.say(fileRequest("t2", "u1", "bfolder_1.b", shop)) // the agent didn't ask for this one
	x.host(refused("t2", "NOT_APPROVED"))
	x.say(fileRequest("t3", "u1", "bf_1", pay))
	x.host(refused("t3", "ORIGIN_MISMATCH"))
	x.say(fileRequest("t5", "u1", "bf_1", shop))
	if c := x.chunk(); c.TransferID != "t5" || string(c.Data) != "x" {
		t.Errorf("%+v", c)
	}
}

func TestFileRefused(t *testing.T) {
	open := func(f *File, err error) filesFunc {
		return func(context.Context, string, string) (*File, error) { return f, err }
	}
	file := func(name string, size int64, content string) filesFunc {
		return open(&File{Name: name, Size: size, Content: io.NopCloser(strings.NewReader(content))}, nil)
	}
	never := filesFunc(func(context.Context, string, string) (*File, error) {
		t.Error("opened")
		return nil, ErrFileNotApproved
	})
	for name, c := range map[string]struct {
		files   Files
		request string
		why     string
	}{
		"another file":            {never, fileRequest("t1", "u1", "bf_2", shop), "NOT_APPROVED"},
		"another website":         {never, fileRequest("t1", "u1", "bf_1", pay), "ORIGIN_MISMATCH"},
		"nobody asked":            {never, fileRequest("t1", "u2", "bf_1", shop), "NOT_APPROVED"},
		"no more approved":        {open(nil, ErrFileNotApproved), fileRequest("t1", "u1", "bf_1", shop), "NOT_APPROVED"},
		"no more for the website": {open(nil, fmt.Errorf("x: %w", ErrFileOriginMismatch)), fileRequest("t1", "u1", "bf_1", shop), "ORIGIN_MISMATCH"},
		"can't be read":           {open(nil, errors.New("/home/someone/secret")), fileRequest("t1", "u1", "bf_1", shop), "NOT_APPROVED"},
		"no size":                 {file("a", -1, ""), fileRequest("t1", "u1", "bf_1", shop), "NOT_APPROVED"},
		"shorter now":             {file("a", 5, "four"), fileRequest("t1", "u1", "bf_1", shop), "NOT_APPROVED"},
		"longer now":              {file("a", 3, "four"), fileRequest("t1", "u1", "bf_1", shop), "NOT_APPROVED"},
		"a path":                  {file("/home/a", 4, "four"), fileRequest("t1", "u1", "bf_1", shop), "NOT_APPROVED"},
	} {
		t.Run(name, func(t *testing.T) {
			x := uploading(t, c.files)
			x.say(c.request)
			x.host(refused("t1", c.why))
		})
	}
	t.Run("after the answer", func(t *testing.T) {
		x := uploading(t, never)
		x.say(`{"response":{"request_id":"u1","session_generation":"7","error":{"code":"BROWSER_ERROR_CODE_TIMEOUT"}}}`)
		x.say(fileRequest("t1", "u1", "bf_1", shop))
		x.host(refused("t1", "NOT_APPROVED"))
	})
}

// A file that is still being opened when something comes in between.
func TestFileInterrupted(t *testing.T) {
	const stopped = "stopped"
	for name, c := range map[string]struct {
		act  func(x *extension)
		want []string // of the host
	}{
		"cancel": {func(x *extension) { x.say(`{"file_cancel":{"transfer_id":"t1"}}`) }, nil},
		"policy": {func(x *extension) { x.must(x.bridge.SetPolicy("s1", Policy{})) },
			[]string{`{"policy":{"share_id":"s1","policy":{}}}`, refused("t1", "NOT_APPROVED")}},
		"session": {func(x *extension) { x.must(x.bridge.EndSession("s1", 7)) },
			[]string{`{"session_end":{"share_id":"s1","session_generation":"7"}}`}},
		"share": {func(x *extension) { x.say(`{"share_ended":{"share_id":"s1","reason":"USER_STOPPED"}}`) }, nil},
		"EOF":   {func(x *extension) { x.out.Close() }, nil},
	} {
		t.Run(name, func(t *testing.T) {
			steps := make(chan string, 2)
			x := uploading(t, filesFunc(func(ctx context.Context, _, _ string) (*File, error) {
				steps <- "opening"
				<-ctx.Done()
				steps <- stopped
				// As if it had been just in time: nothing of it may be sent.
				return fileOf([]byte("late"))(ctx, "", "")
			}))
			x.say(fileRequest("t1", "u1", "bf_1", shop))
			next(t, steps, "opening")
			c.act(x)
			if got := next(t, steps, stopped); got != stopped {
				t.Error(got)
			}
			x.host(c.want...)
			x.out.Close()
			next(t, x.result, "end")
			if rest := slices.Collect(func(yield func(string) bool) {
				for m := range x.got {
					yield(m)
				}
			}); len(rest) > 0 {
				t.Errorf("the host also sent %q", rest)
			}
		})
	}
}

func TestCancelBetweenChunks(t *testing.T) {
	x := uploading(t, fileOf(make([]byte, MaxUnasked)))
	x.say(fileRequest("t1", "u1", "bf_1", shop))
	x.chunk()
	x.say(`{"file_cancel":{"transfer_id":"t1"}}`)
	// The event says that the cancel has been read. The decision then marks its place.
	x.say(`{"blocked":{"share_id":"s1","block_id":"b","kind":"POPUP","origin":"https://pay.example","url":""}}`)
	x.event("blocked b POPUP " + pay)
	x.must(x.bridge.Decide("s1", "b", false))
	for i := 1; ; i++ {
		b := next(t, x.got, "decision")
		if strings.HasPrefix(b, `{"decision"`) {
			break
		}
		if i == MaxUnasked/MaxFileChunk {
			t.Log("the file was faster") // no error, but it doesn't happen with a slow reader
		}
	}
	x.out.Close()
	x.event("session ended s1 7 DISCONNECTED", "share ended s1 DISCONNECTED")
	x.end(nil) // no chunk after the decision
}

func TestTransferIDInUse(t *testing.T) {
	x := uploading(t, filesFunc(func(ctx context.Context, _, _ string) (*File, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}))
	x.say(fileRequest("t1", "u1", "bf_1", shop))
	x.say(fileRequest("t1", "u1", "bf_1", shop))
	x.event("session ended s1 7 FAILED", "share ended s1 FAILED")
	x.end(ErrProtocol)
}

type stuck struct{ closed chan struct{} }

func (s stuck) Write([]byte) (int, error) { <-s.closed; return 0, io.ErrClosedPipe }
func (s stuck) Close() error              { close(s.closed); return nil }

// A browser that doesn't read can't keep Run from ending.
func TestAWriteThatDoesNotEnd(t *testing.T) {
	in, _ := io.Pipe()
	b := NewBridge(in, stuck{make(chan struct{})}, make(recorder, 1), nil)
	b.hello = 10 * time.Millisecond
	result := make(chan error, 1)
	go func() { result <- b.Run(context.Background()) }()
	if err := next(t, result, "end"); !errors.Is(err, ErrNoHello) {
		t.Error(err)
	}
}
