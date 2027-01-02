// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/browserbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/desktop"
	"github.com/Work-Fort/Scope/go/scope/internal/devicebridge"
	"github.com/Work-Fort/Scope/go/scope/internal/nativemessaging"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

// chromeEnv makes the test program the isolated Chrome.
const chromeEnv = "SCOPE_DESKTOP_TEST_CHROME"

// TestMain is also what a browser starts: the isolated Chrome, or the host for the
// extension, which is the program itself.
func TestMain(m *testing.M) {
	switch {
	case os.Getenv(chromeEnv) != "":
		mockChrome(os.NewFile(3, "in"), os.NewFile(4, "out"))
		return
	case nativemessaging.StartedByBrowser(os.Args[1:]):
		main()
		return
	}
	os.Exit(m.Run())
}

const shop, pay = "https://shop.example", "https://pay.example"

// fort is a Nexus with one tunnel.
type fort struct {
	t      *testing.T
	server *httptest.Server
	conns  chan *websocket.Conn
	ws     *websocket.Conn
	bridge *devicebridge.Bridge
	agent  string              // who opens streams
	frames chan map[string]any // control frames, except those of streams
	write  sync.Mutex

	mu      sync.Mutex
	streams map[uint32]*agentConn
	last    uint32
	leases  int
	calls   []string // what the app itself asked of the fort
}

// Call takes the leases that the app asks for, and tells of them over the tunnel.
func (f *fort) Call(_ context.Context, service, method, path string, body []byte) (int, []byte, error) {
	f.mu.Lock()
	f.calls = append(f.calls, service+" "+method+" "+path)
	f.mu.Unlock()
	if service != "nexus" || path != "/v1/remote-devices/rdev_b/lease" {
		return 0, nil, fmt.Errorf("%s %s %s", service, method, path)
	}
	switch method {
	case http.MethodPost:
		if want := `{"vm_id":"vm_1","until_revoked":true}`; string(body) != want {
			return 0, nil, fmt.Errorf("lease %s, want %s", body, want)
		}
		f.lend()
	case http.MethodDelete:
		f.revoke()
	}
	return http.StatusOK, []byte("{}"), nil
}

func (f *fort) Dial(ctx context.Context, _, path string) (*websocket.Conn, error) {
	ws, _, err := websocket.DefaultDialer.DialContext(ctx, "ws"+strings.TrimPrefix(f.server.URL, "http")+path, nil)
	return ws, err
}

type noPhones struct{}

func (noPhones) List() ([]devicebridge.LocalDevice, error) { return nil, nil }
func (noPhones) Open(context.Context, string) (devicebridge.Link, error) {
	return nil, devicebridge.ErrNotAttached
}
func (noPhones) HeldByOther(string) (by devicebridge.Holder, held, known bool) { return }

// newFort runs a device bridge with these browsers, which the user turned on, and a Nexus.
// The bridge connects while there is a browser.
func newFort(t *testing.T, b *browsers) *fort {
	f := newNexus(t)
	f.bridge = devicebridge.New(devicebridge.Options{Nexus: f, Transport: noPhones{}, Browsers: b, ConfigDir: t.TempDir()})
	share := func(localID string) {
		if err := f.bridge.ShareBrowser(localID, false); err != nil {
			t.Error(err)
		}
	}
	// Before the list, or a tab that is shared in between is missed.
	b.tabs.adding = func(id string) { share(devicebridge.BrowserLocalID(id)) }
	devices, err := b.List()
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range devices {
		share(d.LocalID)
	}
	f.run()
	return f
}

// newNexus has no bridge yet.
func newNexus(t *testing.T) *fort {
	f := &fort{t: t, agent: "Ada", conns: make(chan *websocket.Conn, 1), frames: make(chan map[string]any, 100), streams: map[uint32]*agentConn{}}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if ws, err := new(websocket.Upgrader).Upgrade(w, r, nil); err == nil {
			f.conns <- ws
		}
	}))
	t.Cleanup(f.server.Close)
	return f
}

func (f *fort) run() {
	t := f.t
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); f.bridge.Run(ctx) }()
	t.Cleanup(func() { stop(); within(t, done, "end of the bridge") })
	go func() {
		for {
			select {
			case ws := <-f.conns:
				f.write.Lock()
				f.ws = ws
				f.write.Unlock()
				go f.read(ws)
			case <-done:
				return
			}
		}
	}()
}

func (f *fort) read(ws *websocket.Conn) {
	for {
		kind, data, err := ws.ReadMessage()
		if err != nil {
			f.mu.Lock()
			defer f.mu.Unlock()
			for _, s := range f.streams {
				select {
				case s.closed <- "disconnected":
				default: // it ended before
				}
				s.w.Close()
			}
			return
		}
		if kind == websocket.BinaryMessage {
			if s := f.stream(binary.BigEndian.Uint32(data)); s != nil {
				s.w.Write(data[4:])
			}
			continue
		}
		var m map[string]any
		json.Unmarshal(data, &m)
		id, _ := m["stream_id"].(float64)
		s := f.stream(uint32(id))
		switch m["type"] {
		case "stream_ready":
			s.opened <- ""
		case "stream_close":
			why, _ := m["reason"].(string)
			select {
			case s.opened <- why:
			default:
			}
			s.closed <- why
			s.w.Close()
		default:
			f.frames <- m
		}
	}
}

func (f *fort) stream(id uint32) *agentConn {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.streams[id]
}

func (f *fort) send(format string, args ...any) {
	f.t.Helper()
	f.write.Lock()
	defer f.write.Unlock()
	if err := f.ws.WriteMessage(websocket.TextMessage, fmt.Appendf(nil, format, args...)); err != nil {
		f.t.Fatal(err)
	}
}

// device waits for a list with exactly one device, which must be a browser, and
// registers it; with none it waits for an empty list.
func (f *fort) device(some bool) (serial string) {
	f.t.Helper()
	for {
		m := within(f.t, f.frames, "register")
		devices, _ := m["devices"].([]any)
		if m["type"] != "register" || (len(devices) > 0) != some {
			continue
		}
		if !some {
			return ""
		}
		d := devices[0].(map[string]any)
		serial = d["serial"].(string)
		// Nexus keeps who may use a tab only for this share, so it has to know which is one.
		if tab := strings.HasPrefix(serial, "tab_"); len(devices) != 1 || d["kind"] != "browser" || d["local_id"] != "browser:"+serial || (d["session_only"] == true) != tab {
			f.t.Fatalf("%v", devices)
		}
		f.send(`{"type":"registered","devices":[{"id":"rdev_b","kind":"browser","serial":%q}]}`, serial)
		return serial
	}
}

// lend leases the device to an agent.
func (f *fort) lend() {
	f.t.Helper()
	f.lendTo("Ada")
}

func (f *fort) lendTo(agent string) {
	f.t.Helper()
	f.leases++
	f.send(`{"type":"lease_updated","device_id":"rdev_b","lease_generation":"%d","lease":{"lease_id":"l%[1]d","device_id":"rdev_b","lessee":%q,"vm_id":"vm_1","lent_by":"owner","until_revoked":true}}`, f.leases, agent)
}

// open leases the device to an agent, whose stream it opens.
func (f *fort) open() *agentConn {
	f.t.Helper()
	f.lend()
	c := f.openAs("browser", f.leases)
	if why := within(f.t, c.opened, "stream"); why != "" {
		f.t.Fatal("not opened:", why)
	}
	return c
}

func (f *fort) openAs(kind string, lease int) *agentConn {
	r, w := io.Pipe()
	f.mu.Lock()
	f.last++
	c := &agentConn{PipeReader: r, w: w, f: f, id: f.last, opened: make(chan string, 1), closed: make(chan string, 1)}
	f.streams[c.id] = c
	f.mu.Unlock()
	f.send(`{"type":"stream_open","stream_id":%d,"device_id":"rdev_b","lease_id":"l%d","lease_generation":"%[2]d","kind":%q,"recipient":%q}`, c.id, lease, kind, f.agent)
	return c
}

func (f *fort) revoke() {
	f.t.Helper()
	f.leases++
	f.send(`{"type":"lease_updated","device_id":"rdev_b","lease_generation":"%d","lease":null}`, f.leases)
}

// agentConn is a stream on the agent's side.
type agentConn struct {
	*io.PipeReader
	w              *io.PipeWriter
	f              *fort
	id             uint32
	opened, closed chan string
}

func (c *agentConn) Write(p []byte) (int, error) {
	c.f.write.Lock()
	defer c.f.write.Unlock()
	return len(p), c.f.ws.WriteMessage(websocket.BinaryMessage, append(binary.BigEndian.AppendUint32(nil, c.id), p...))
}

type answered struct {
	*browserbridge.Answer
	err error
}

func do(c *browserbridge.Client, id string, r *browserbridge.Request) <-chan answered {
	r.RequestId = id
	out := make(chan answered, 1)
	go func() {
		a, err := c.Do(context.Background(), r)
		out <- answered{a, err}
	}()
	return out
}

func click() *browserbridge.Request {
	return &browserbridge.Request{Action: &browserv1.BrowserBridgeRequest_Click{Click: &browserv1.BrowserClickAction{ElementRef: "e1"}}}
}

func upload(file string) *browserbridge.Request {
	return &browserbridge.Request{Action: &browserv1.BrowserBridgeRequest_UploadApprovedFile{
		UploadApprovedFile: &browserv1.BrowserUploadApprovedFileAction{ElementRef: "e2", FileId: file}}}
}

func navigate(url string) *browserbridge.Request {
	return &browserbridge.Request{Action: &browserv1.BrowserBridgeRequest_Navigate{Navigate: &browserv1.BrowserNavigateAction{Url: url}}}
}

// chrome is the user's own browser with the extension, behind the host's process.
type chrome struct {
	t   *testing.T
	in  io.WriteCloser
	got chan nativemessaging.Message
}

// newChrome starts the host for real, as Chrome does.
func newChrome(t *testing.T) *chrome {
	host := exec.Command(os.Args[0], "chrome-extension://abcdefghijklmnopabcdefghijklmnop/")
	in, err := host.StdinPipe()
	out, err2 := host.StdoutPipe()
	host.Stderr = os.Stderr
	if err := errors.Join(err, err2, host.Start()); err != nil {
		t.Fatal(err)
	}
	x := &chrome{t: t, in: in, got: make(chan nativemessaging.Message, 100)}
	read := make(chan struct{})
	go func() {
		defer close(read)
		for {
			b, err := nativemessaging.ReadFrame(out, nativemessaging.MaxToExtension)
			if err != nil {
				return
			}
			m, err := nativemessaging.DecodeHost(b)
			if err != nil {
				t.Errorf("the host sent %.200s: %v", b, err)
			}
			x.got <- m
		}
	}()
	t.Cleanup(func() {
		in.Close()
		within(t, read, "end of the host")
		if err := host.Wait(); err != nil {
			t.Error("the host:", err)
		}
	})
	return x
}

func (x *chrome) say(m nativemessaging.Message) {
	x.t.Helper()
	b, err := nativemessaging.Encode(m)
	if err != nil {
		x.t.Fatal(err)
	}
	if _, err := x.in.Write(append(binary.NativeEndian.AppendUint32(nil, uint32(len(b))), b...)); err != nil {
		x.t.Fatal(err)
	}
}

func (x *chrome) answer(r *wire.BrowserRequest, a *wire.BrowserResponse) {
	x.t.Helper()
	a.RequestId, a.SessionGeneration = r.GetRequestId(), r.GetSessionGeneration()
	x.say(&nativemessaging.Response{BrowserResponse: a})
}

func (x *chrome) fail(r *wire.BrowserRequest, code browserbridge.ErrorCode) {
	x.t.Helper()
	x.answer(r, &wire.BrowserResponse{Result: &browserv1.BrowserBridgeResponse_Error{Error: &browserv1.BrowserBridgeError{Code: code}}})
}

// ends is what the extension sends when the user ends the share.
func (x *chrome) ends(generation uint64, code browserbridge.ErrorCode, reason nativemessaging.EndReason) {
	x.t.Helper()
	x.fail(&wire.BrowserRequest{SessionGeneration: generation}, code)
	x.say(&nativemessaging.ShareEnded{ShareID: "s1", Reason: reason})
}

// hears is the host's next message.
func hears[M nativemessaging.Message](x *chrome) M {
	x.t.Helper()
	next := within(x.t, x.got, "message of the host")
	m, ok := next.(M)
	if !ok {
		x.t.Fatalf("the host sent %T %+[1]v, not %T", next, m)
	}
	return m
}

var ok = &wire.BrowserResponse{Result: &browserv1.BrowserBridgeResponse_ActionOk{ActionOk: &browserv1.BrowserActionOk{TargetOrigin: shop}}}

// runningApp makes this test the WorkFort that a host finds.
func runningApp(t *testing.T) *browsers {
	dir := privateHome(t)
	b := newBrowsers(t.Context(), t.TempDir(), browserbridge.Launcher{Dir: filepath.Join(t.TempDir(), "sessions")}, func(string) string { return "Ada" })
	i, err := desktop.Acquire(dir, nil, func([]string) {})
	if err != nil {
		t.Fatal(err)
	}
	l, err := i.Listen(browserChannel)
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); b.serve(ctx, l) }()
	t.Cleanup(func() { stop(); within(t, done, "end of the connections"); b.close(); i.Close() })
	return b
}

// privateHome keeps this test and its hosts away from the user's own WorkFort. It
// returns where the two meet.
func privateHome(t *testing.T) string {
	home := t.TempDir()
	for _, name := range []string{"HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "XDG_DATA_HOME", "AppData", "LocalAppData"} {
		t.Setenv(name, home)
	}
	return desktop.InstanceDir(systemPlaces().config)
}

// share connects the extension and shares a tab. The tab is there when it returns, so
// that a fort that comes later finds it.
func share(t *testing.T, b *browsers) *chrome {
	x := newChrome(t)
	x.say(&nativemessaging.ExtensionHello{ProtocolVersion: 1, ExtensionVersion: "0.1.0"})
	hears[*nativemessaging.HostHello](x)
	x.say(&nativemessaging.Share{ShareID: "s1", TargetOrigin: shop})
	eventually(t, "the tab is shared", func() bool {
		b.tabs.mu.Lock()
		defer b.tabs.mu.Unlock()
		return len(b.tabs.byID) > 0
	})
	return x
}

// begin opens the agent's stream, up to the hello.
func (x *chrome) begin(f *fort) (*browserbridge.Client, *agentConn, *nativemessaging.SessionStart) {
	x.t.Helper()
	return x.hello(f.open())
}

func (x *chrome) hello(conn *agentConn) (*browserbridge.Client, *agentConn, *nativemessaging.SessionStart) {
	x.t.Helper()
	s := hears[*nativemessaging.SessionStart](x)
	x.say(&nativemessaging.SessionReady{ShareID: "s1", SessionGeneration: s.SessionGeneration, TargetOrigin: shop})
	c, err := browserbridge.Connect(conn)
	if err != nil {
		x.t.Fatal(err)
	}
	if h := c.Hello; h.GetSessionGeneration() != uint64(s.SessionGeneration) || h.GetTargetOrigin() != shop || len(h.GetCapabilities().GetCapabilities()) != len(tabCapabilities) {
		x.t.Fatalf("hello %v", h)
	}
	return c, conn, s
}

func (x *chrome) quiet() {
	x.t.Helper()
	select {
	case m := <-x.got:
		x.t.Errorf("the host also sent %T %+[1]v", m)
	case <-time.After(50 * time.Millisecond):
	}
}

func TestTheHostIsSilentWithoutWorkFort(t *testing.T) {
	dir := privateHome(t)
	for _, args := range [][]string{{"chrome-extension://abcdefghijklmnopabcdefghijklmnop/"}, {"chrome-extension://abcdefghijklmnopabcdefghijklmnop/", "--parent-window=0"}} {
		host := exec.Command(os.Args[0], args...)
		var out bytes.Buffer
		host.Stdout = &out
		in, _ := host.StdinPipe() // stays open, as Chrome's does
		defer in.Close()
		if err := host.Run(); err != nil || out.Len() != 0 {
			t.Errorf("%v, wrote %q", err, out.String())
		}
	}
	// Neither does it make itself the one that runs.
	i, err := desktop.Acquire(dir, nil, func([]string) {})
	if err != nil {
		t.Fatal(err)
	}
	i.Close()
}

func TestASharedTabOverTheBridge(t *testing.T) {
	b := runningApp(t)
	x := share(t, b)
	f := newFort(t, b)
	id := f.device(true)
	devices, _ := b.List()
	if len(devices) != 1 || !devices[0].SessionOnly || devices[0].Browser != nil {
		t.Fatalf("%+v", devices)
	}

	// Nothing gets to the extension without a lease, or below with that of another kind.
	if why := within(t, f.openAs("browser", 1).opened, "refusal"); why != string(devicebridge.StaleBinding) {
		t.Fatal(why)
	}
	x.quiet()

	c, conn, start := x.begin(f)
	if p := start.Policy; start.AgentName != "Ada" || len(p.ApprovedOrigins) != 1 || p.ApprovedOrigins[0] != shop || len(p.Files) != 0 {
		t.Fatalf("%+v", start)
	}
	for _, open := range []*agentConn{f.openAs("adb", f.leases), f.openAs("serial", f.leases), f.openAs("browser", f.leases-1)} {
		if why := within(t, open.opened, "refusal"); why != string(devicebridge.StaleBinding) {
			t.Fatal(why)
		}
	}

	got := do(c, "r1", click())
	r := hears[*nativemessaging.Request](x)
	if r.GetClick().GetElementRef() != "e1" || r.GetSessionGeneration() != uint64(start.SessionGeneration) {
		t.Fatalf("%v", r)
	}
	x.answer(r.BrowserRequest, ok)
	if a := within(t, got, "answer"); a.err != nil || a.Response.GetActionOk().GetTargetOrigin() != shop {
		t.Fatalf("%+v", a)
	}

	// Another website: the user decides, and the agent never gets the address.
	got = do(c, "r2", click())
	r = hears[*nativemessaging.Request](x)
	x.say(&nativemessaging.Blocked{ShareID: "s1", BlockID: "b1", Kind: nativemessaging.BlockNavigation, Origin: pay, URL: pay + "/?token=secret"})
	x.fail(r.BrowserRequest, browserbridge.CodeOriginApprovalRequired)
	if a := within(t, got, "answer"); a.err != nil || a.Response.GetError().GetCode() != browserbridge.CodeOriginApprovalRequired {
		t.Fatalf("%+v", a)
	}
	if w, waits := b.tabs.Blocked(id); !waits || w.Origin != pay {
		t.Fatalf("%+v", w)
	}
	if err := b.tabs.Decide(id, "other", true); !errors.Is(err, nativemessaging.ErrNoBlock) {
		t.Error(err)
	}
	if err := b.tabs.Decide(id, "b1", true); err != nil {
		t.Fatal(err)
	}
	if d := hears[*nativemessaging.Decision](x); d.BlockID != "b1" || !d.Approved {
		t.Fatalf("%+v", d)
	}
	if _, waits := b.tabs.Blocked(id); waits {
		t.Error("it still waits")
	}

	// A file, for the website that it was approved for.
	path := filepath.Join(t.TempDir(), "board.txt")
	if err := os.WriteFile(path, []byte("gerber"), 0o600); err != nil {
		t.Fatal(err)
	}
	item, err := browserbridge.NewSharedItem(path, false)
	if err == nil {
		err = errors.Join(item.Allow([]string{shop + "/cart"}, false), b.tabs.ShareFiles(id, []browserbridge.SharedItem{item}))
	}
	if err != nil {
		t.Fatal(err)
	}
	file := item.ID
	if p := hears[*nativemessaging.PolicyChange](x).Policy; len(p.Files) != 1 || p.Files[0].FileID != file || len(p.ApprovedOrigins) != 2 {
		t.Fatalf("%+v", p)
	}
	for i, want := range []string{"gerber", ""} {
		if want == "" { // no longer what the user saw
			if err := os.WriteFile(path, []byte("something else"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		got = do(c, fmt.Sprint("up", i), upload(file))
		r = hears[*nativemessaging.Request](x)
		x.say(&nativemessaging.FileRequest{TransferID: fmt.Sprint("t", i), RequestID: r.GetRequestId(), SessionGeneration: start.SessionGeneration, FileID: file, Origin: shop})
		if want != "" {
			if k := hears[*nativemessaging.FileChunk](x); string(k.Data) != want || k.Name != "board.txt" || k.TotalBytes != int64(len(want)) {
				t.Fatalf("%+v", k)
			}
			x.answer(r.BrowserRequest, ok)
		} else {
			hears[*nativemessaging.FileRefused](x)
			x.fail(r.BrowserRequest, browserbridge.CodeFileNotApproved)
		}
		if a := within(t, got, "answer"); a.err != nil || (a.Response.GetError() == nil) != (want != "") {
			t.Fatalf("%+v", a)
		}
	}

	// The end of the lease ends the session at once, and the tab stays shared.
	got = do(c, "r3", click())
	hears[*nativemessaging.Request](x)
	f.revoke()
	if e := hears[*nativemessaging.SessionEnd](x); e.SessionGeneration != start.SessionGeneration {
		t.Fatalf("%+v", e)
	}
	if a := within(t, got, "answer"); !errors.Is(a.err, browserbridge.ErrLost) {
		t.Fatalf("%+v", a)
	}
	if why := within(t, conn.closed, "close"); why != string(devicebridge.EOF) {
		t.Error(why)
	}

	// The next lease has a new session, with what the user has approved.
	c, conn, next := x.begin(f)
	if next.SessionGeneration <= start.SessionGeneration || len(next.Policy.ApprovedOrigins) != 2 || len(next.Policy.Files) != 1 {
		t.Fatalf("%+v", next)
	}
	got = do(c, "r1", click())
	r = hears[*nativemessaging.Request](x)
	x.fail(r.BrowserRequest, browserbridge.CodeCancelled)
	x.ends(uint64(next.SessionGeneration), browserbridge.CodeCancelled, nativemessaging.UserStopped)
	if a := within(t, got, "answer"); a.err != nil || a.Response.GetError().GetCode() != browserbridge.CodeCancelled {
		t.Fatalf("%+v", a)
	}
	var end *browserbridge.Error
	if _, err := c.Receive(); !errors.As(err, &end) || end.Code != browserbridge.CodeCancelled {
		t.Error(err)
	}
	if why := within(t, conn.closed, "close"); why != string(devicebridge.Unplugged) {
		t.Error(why)
	}
	f.device(false)
	if _, err := b.Open(t.Context(), devicebridge.BrowserLocalID(id)); !errors.Is(err, devicebridge.ErrNotAttached) {
		t.Error("the share came back:", err)
	}
	if err := b.tabs.Allow(id); !errors.Is(err, nativemessaging.ErrNoShare) {
		t.Error(err)
	}

	// Another share is another device.
	x.say(&nativemessaging.Share{ShareID: "s2", TargetOrigin: shop})
	if other := f.device(true); other == id {
		t.Error("the same serial")
	}
	x.quiet()
}

// What "Choose agent…" and "Disconnect" in Settings do with a shared tab. The page's half,
// with the same commands, is "a shared tab" in web/shell/e2e/device-bridge.spec.ts. The fort
// refuses every call but the lease's, so no lasting rule is made.
func TestSessionOnlyTabLendAndRevokeFromSettings(t *testing.T) {
	b := runningApp(t)
	x := share(t, b)
	f := newFort(t, b)
	f.device(true)
	invoke := func(command, args string) {
		t.Helper()
		if _, err := f.bridge.Invoke(t.Context(), command, json.RawMessage(args)); err != nil {
			t.Fatal(command, err)
		}
	}
	// status waits until the app says this about its devices.
	status := func(what string, holds func([]devicebridge.DeviceStatus) bool) {
		t.Helper()
		for deadline := time.Now().Add(10 * time.Second); !holds(f.bridge.Status().Devices); time.Sleep(time.Millisecond) {
			if time.Now().After(deadline) {
				t.Fatalf("not %s: %+v", what, f.bridge.Status().Devices)
			}
		}
	}
	free := func(d []devicebridge.DeviceStatus) bool {
		return len(d) == 1 && d[0].DeviceID != nil && d[0].Lease == nil
	}
	refused := func() {
		t.Helper()
		if why := within(t, f.openAs("browser", f.leases).opened, "refusal"); why != string(devicebridge.StaleBinding) {
			t.Fatal(why)
		}
		x.quiet()
	}
	// lend shares the tab with the agent, who then clicks in it.
	lend := func() (*browserbridge.Client, *agentConn, *nativemessaging.SessionStart) {
		t.Helper()
		invoke("lend_device", `{"deviceId":"rdev_b","vmId":"vm_1","untilRevoked":true}`)
		status("lent", func(d []devicebridge.DeviceStatus) bool {
			return len(d) == 1 && d[0].SessionOnly && d[0].Lease != nil && d[0].Lease.Lessee == "Ada" && *d[0].Lease.VMID == "vm_1" && d[0].Lease.UntilRevoked
		})
		// Another agent gets nothing, also with the ID of the lease.
		f.agent = "Eve"
		refused()
		f.agent = "Ada"
		conn := f.openAs("browser", f.leases)
		if why := within(t, conn.opened, "stream"); why != "" {
			t.Fatal("not opened:", why)
		}
		c, _, start := x.hello(conn)
		if start.AgentName != "Ada" {
			t.Fatalf("%+v", start)
		}
		got := do(c, "r1", click())
		x.answer(hears[*nativemessaging.Request](x).BrowserRequest, ok)
		if a := within(t, got, "answer"); a.err != nil || a.Response.GetActionOk().GetTargetOrigin() != shop {
			t.Fatalf("%+v", a)
		}
		return c, conn, start
	}

	status("registered", free)
	refused()

	// The title is for the user: the page gets it, and the fort no new list.
	x.say(&nativemessaging.TabTitle{ShareID: "s1", Title: " Cart ", Origin: shop})
	status("titled", func(d []devicebridge.DeviceStatus) bool {
		return free(d) && d[0].PageTitle == "Cart" && d[0].PageOrigin == shop && d[0].Label == tabLabel
	})
	select {
	case m := <-f.frames:
		t.Fatalf("told the fort %v", m)
	default:
	}
	c, conn, start := lend()

	// Disconnect ends it at once, also what runs, and the tab stays shared.
	got := do(c, "r2", click())
	hears[*nativemessaging.Request](x)
	invoke("take_back_device", `{"deviceId":"rdev_b"}`)
	if e := hears[*nativemessaging.SessionEnd](x); e.SessionGeneration != start.SessionGeneration {
		t.Fatalf("%+v", e)
	}
	if a := within(t, got, "answer"); !errors.Is(a.err, browserbridge.ErrLost) {
		t.Fatalf("%+v", a)
	}
	within(t, conn.closed, "close")
	status("free again", free)
	refused()

	// The end of the share ends the next loan too.
	c, conn, start = lend()
	x.ends(uint64(start.SessionGeneration), browserbridge.CodeCancelled, nativemessaging.UserStopped)
	var end *browserbridge.Error
	if _, err := c.Receive(); !errors.As(err, &end) || end.Code != browserbridge.CodeCancelled {
		t.Error(err)
	}
	if why := within(t, conn.closed, "close"); why != string(devicebridge.Unplugged) {
		t.Error(why)
	}
	f.device(false)
	status("gone", func(d []devicebridge.DeviceStatus) bool { return len(d) == 0 })
	refused()
}

func TestASharedTabForEveryWebsite(t *testing.T) {
	b := runningApp(t)
	x := share(t, b)
	f := newFort(t, b)
	id := f.device(true)
	_, _, start := x.begin(f)
	if start.Policy.AllowAnyOrigin {
		t.Fatal("allowed without the user")
	}
	path := filepath.Join(t.TempDir(), "board.txt")
	if err := os.WriteFile(path, []byte("gerber"), 0o600); err != nil {
		t.Fatal(err)
	}

	// The user allows them all while a step waits.
	x.say(&nativemessaging.Blocked{ShareID: "s1", BlockID: "b1", Kind: nativemessaging.BlockPopup, Origin: pay, URL: pay})
	for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(time.Millisecond) {
		if _, waits := b.tabs.Blocked(id); waits {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("nothing waits")
		}
	}
	if err := b.tabs.ApproveAnyOrigin(id); err != nil {
		t.Fatal(err)
	}
	if p := hears[*nativemessaging.PolicyChange](x).Policy; !p.AllowAnyOrigin || len(p.ApprovedOrigins) != 1 || len(p.Capabilities) != len(tabCapabilities) {
		t.Fatalf("%+v", p)
	}
	if _, waits := b.tabs.Blocked(id); waits {
		t.Error("it still waits")
	}
	if err := b.tabs.Decide(id, "b1", true); !errors.Is(err, nativemessaging.ErrNoBlock) {
		t.Error(err)
	}

	// It holds with later approvals and in the next session.
	item, err := browserbridge.NewSharedItem(path, false)
	if err == nil {
		err = errors.Join(item.Allow([]string{shop}, false), b.tabs.ShareFiles(id, []browserbridge.SharedItem{item}))
	}
	if err != nil {
		t.Fatal(err)
	}
	if p := hears[*nativemessaging.PolicyChange](x).Policy; !p.AllowAnyOrigin || len(p.Files) != 1 || len(p.Files[0].Origins) != 1 || p.Files[0].Origins[0] != shop {
		t.Fatalf("%+v", p)
	}
	f.revoke()
	hears[*nativemessaging.SessionEnd](x)
	c, _, start := x.begin(f)
	if !start.Policy.AllowAnyOrigin {
		t.Fatalf("%+v", start.Policy)
	}

	// It ends with the share.
	x.ends(uint64(start.SessionGeneration), browserbridge.CodeCancelled, nativemessaging.UserStopped)
	var end *browserbridge.Error
	if _, err := c.Receive(); !errors.As(err, &end) || end.Code != browserbridge.CodeCancelled {
		t.Error(err)
	}
	f.device(false)
	if err := b.tabs.ApproveAnyOrigin(id); !errors.Is(err, nativemessaging.ErrNoShare) {
		t.Error(err)
	}
	x.say(&nativemessaging.Share{ShareID: "s2", TargetOrigin: shop})
	f.device(true)
	f.open()
	if s := hears[*nativemessaging.SessionStart](x); s.ShareID != "s2" || s.Policy.AllowAnyOrigin || len(s.Policy.Files) != 0 {
		t.Fatalf("%+v", s)
	}
}

// The bridge can be about to tell of a step when the user allows every website.
func TestABlockThatCrossesWithAnApproval(t *testing.T) {
	s := newSharedTabs(filepath.Join(t.TempDir(), "generation"), nil)
	x := &extension{tabs: s}
	x.bridge = nativemessaging.NewBridge(nil, nil, x, x)
	x.Shared(nativemessaging.Share{ShareID: "s1", TargetOrigin: shop})
	tab, step := x.shared(), nativemessaging.Blocked{ShareID: "s1", BlockID: "b1", Origin: pay}
	x.Blocked(step)
	if _, waits := s.Blocked(tab.id); !waits {
		t.Error("it doesn't wait")
	}
	// The bridge has no such share, but the choice is made before it is asked.
	if err := s.ApproveAnyOrigin(tab.id); !errors.Is(err, nativemessaging.ErrNoShare) {
		t.Error(err)
	}
	x.Blocked(step)
	if _, waits := s.Blocked(tab.id); waits {
		t.Error("it waits for nobody")
	}
}

// The extension has a connection for each tab, and with it a host.
func TestSeveralSharedTabsOfOneBrowser(t *testing.T) {
	b := runningApp(t)
	ids := func(want int) map[string]string {
		t.Helper()
		var byTitle map[string]string
		for range 500 {
			byTitle = map[string]string{}
			for _, d := range b.tabs.list() {
				byTitle[d.PageTitle] = strings.TrimPrefix(d.LocalID, devicebridge.BrowserLocalID(""))
			}
			if _, untold := byTitle[""]; !untold && len(byTitle) == want {
				return byTitle
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("%v, want %d tabs", byTitle, want)
		return nil
	}
	tabs := map[string]*chrome{}
	for _, title := range []string{"one", "two", "three"} {
		x := newChrome(t)
		x.say(&nativemessaging.ExtensionHello{ProtocolVersion: 1, ExtensionVersion: "0.1.0+tab_title"})
		hears[*nativemessaging.HostHello](x)
		hears[*nativemessaging.TabTitleWanted](x)
		x.say(&nativemessaging.Share{ShareID: title, TargetOrigin: shop})
		x.say(&nativemessaging.TabTitle{ShareID: title, Title: title, Origin: shop})
		tabs[title] = x
	}
	all := ids(3)
	// The user stops one in the app, and another in the popup.
	if err := b.tabs.Stop(all["one"]); err != nil {
		t.Error(err)
	}
	if e := hears[*nativemessaging.ShareEnd](tabs["one"]); e.ShareID != "one" {
		t.Errorf("%+v", e)
	}
	if left := ids(2); left["two"] != all["two"] || left["three"] != all["three"] {
		t.Errorf("%v, before %v", left, all)
	}
	tabs["two"].say(&nativemessaging.ShareEnded{ShareID: "two", Reason: nativemessaging.UserStopped})
	if left := ids(1); left["three"] != all["three"] {
		t.Errorf("%v, before %v", left, all)
	}
	tabs["three"].quiet()
}

func TestHowASharedTabEnds(t *testing.T) {
	for name, x := range map[string]struct {
		end  func(x *chrome, b *browsers, id string, generation uint64)
		code browserbridge.ErrorCode
	}{
		"the tab is closed": {func(x *chrome, _ *browsers, _ string, g uint64) {
			x.ends(g, browserbridge.CodeTargetClosed, nativemessaging.TabClosed)
		}, browserbridge.CodeTargetClosed},
		"the browser is gone": {func(x *chrome, _ *browsers, _ string, _ uint64) { x.in.Close() }, browserbridge.CodeTargetClosed},
		"the user stops it in the app": {func(x *chrome, b *browsers, id string, _ uint64) {
			if err := b.tabs.Stop(id); err != nil {
				x.t.Error(err)
			}
			hears[*nativemessaging.ShareEnd](x)
			x.say(&nativemessaging.ShareEnded{ShareID: "s1", Reason: nativemessaging.HostEnded})
		}, browserbridge.CodeCancelled},
	} {
		t.Run(name, func(t *testing.T) {
			b := runningApp(t)
			chrome := share(t, b)
			f := newFort(t, b)
			id := f.device(true)
			c, conn, start := chrome.begin(f)
			x.end(chrome, b, id, uint64(start.SessionGeneration))
			var end *browserbridge.Error
			if _, err := c.Receive(); !errors.As(err, &end) || end.Code != x.code {
				t.Error(err)
			}
			if why := within(t, conn.closed, "close"); why != string(devicebridge.Unplugged) {
				t.Error(why)
			}
			f.device(false)
		})
	}
}

// What the agent does wrong ends its session, but not the share.
func TestAnAgentThatBreaksTheProtocol(t *testing.T) {
	b := runningApp(t)
	x := share(t, b)
	f := newFort(t, b)
	f.device(true)
	for name, c := range map[string]struct {
		bytes []byte
		code  browserbridge.ErrorCode
	}{
		"too long":   {[]byte{0xff, 0xff, 0xff, 0xff}, browserbridge.CodeFrameTooLarge},
		"empty":      {[]byte{0, 0, 0, 0}, browserbridge.CodeInvalidRequest},
		"unreadable": {[]byte{0, 0, 0, 1, 0xff}, browserbridge.CodeInvalidRequest},
	} {
		client, conn, _ := x.begin(f)
		// An unknown field is refused here, and the session goes on.
		conn.Write([]byte{0, 0, 0, 6, 0x0a, 1, 'u', 0xf8, 0x7f, 1})
		if r, err := client.Receive(); err != nil || r.GetRequestId() != "u" || !r.GetError().GetNotExecuted() {
			t.Errorf("%s: %v %v", name, r, err)
		}
		conn.Write(c.bytes)
		var end *browserbridge.Error
		if _, err := client.Receive(); !errors.As(err, &end) || end.Code != c.code {
			t.Errorf("%s: %v", name, err)
		}
		if why := within(t, conn.closed, "close"); why != string(devicebridge.EOF) {
			t.Errorf("%s: %s", name, why)
		}
		hears[*nativemessaging.SessionEnd](x)
	}
}

func TestAnAgentThatDoesNotRead(t *testing.T) {
	st := &tabStream{changed: make(chan struct{}, 1), open: map[string]bool{}}
	big := &wire.BrowserResponse{RequestId: "r", Result: &browserv1.BrowserBridgeResponse_Screenshot{
		Screenshot: &browserv1.BrowserScreenshotChunk{TotalBytes: 1 << 30, Data: make([]byte, 512<<10)}}}
	for range maxUnsent/(512<<10) + 1 {
		st.answer(big)
	}
	if out, closing, why := st.take(); len(out) != 0 || !closing || why == nil {
		t.Error(len(out), closing, why)
	}
}

// After the last request that the extension takes, the stream ends without an error
// once everything has its answer.
func TestTheLastRequestOfASession(t *testing.T) {
	st := &tabStream{changed: make(chan struct{}, 1), open: map[string]bool{"a": true, "b": true}, asked: maxRequests}
	st.answer(st.refusal("b", browserbridge.CodeQueueFull, "", true))
	if out, closing, _ := st.take(); len(out) != 1 || closing {
		t.Fatal("ended with a request open")
	}
	st.answer(st.refusal("a", browserbridge.CodeTimeout, "", false))
	if out, closing, why := st.take(); len(out) != 1 || !closing || why != nil {
		t.Error(out, closing, why)
	}
}

func TestGenerationsOnlyGoUp(t *testing.T) {
	path := filepath.Join(t.TempDir(), "new", "generation")
	last := uint64(0)
	next := func(g *generations) {
		t.Helper()
		n, err := g.next()
		if err != nil || n <= last {
			t.Fatal(n, "after", last, err)
		}
		last = n
	}
	g := &generations{path: path}
	next(g)
	next(g)
	next(&generations{path: path}) // a restart
	// The clock was set back.
	last = uint64(time.Now().Add(time.Hour).UnixMilli())
	os.WriteFile(path, fmt.Appendln(nil, last), 0o600)
	next(&generations{path: path})
}

// mockChrome is an isolated Chrome with one page on every address, except that
// /redirect?to= leads elsewhere.
func mockChrome(in io.Reader, out io.Writer) {
	type object = map[string]any
	send := func(m object) {
		b, _ := json.Marshal(m)
		out.Write(append(b, 0))
	}
	event := func(method string, params object) {
		send(object{"sessionId": "S1", "method": method, "params": params})
	}
	origin, target, waiting := "null", "", 0.0
	for r := bufio.NewReader(in); ; {
		b, err := r.ReadBytes(0)
		if err != nil {
			return
		}
		var c struct {
			ID     float64
			Method string
			Params struct{ URL, Expression string }
		}
		json.Unmarshal(b[:len(b)-1], &c)
		result := object{}
		switch c.Method {
		case "Target.createTarget":
			result = object{"targetId": "T1"}
		case "Target.attachToTarget":
			result = object{"sessionId": "S1"}
		case "Page.getFrameTree":
			result = object{"frameTree": object{"frame": object{"id": "T1", "loaderId": "L1"}}}
		case "Page.createIsolatedWorld":
			result = object{"executionContextId": 1}
		case "Runtime.evaluate":
			result = object{"result": object{"value": origin}}
		case "Page.navigate":
			target, waiting = c.Params.URL, c.ID
			event("Fetch.requestPaused", object{"requestId": "F1", "frameId": "T1", "request": object{"url": target, "method": "GET"}})
			continue
		case "Fetch.continueRequest":
			if u, err := url.Parse(target); err == nil && u.Path == "/redirect" {
				target = u.Query().Get("to")
				event("Fetch.requestPaused", object{"requestId": "F1", "frameId": "T1", "request": object{"url": target, "method": "GET"}})
				break
			}
			origin, _ = browserbridge.OriginOf(target)
			event("Page.lifecycleEvent", object{"frameId": "T1", "loaderId": "L1", "name": "DOMContentLoaded"})
			send(object{"id": waiting, "result": object{"frameId": "T1", "loaderId": "L1"}})
		case "Fetch.failRequest":
			send(object{"id": waiting, "result": object{"frameId": "T1", "errorText": "net::ERR_ABORTED"}})
		}
		send(object{"id": c.ID, "result": result})
	}
}

func TestAnIsolatedBrowserOverTheBridge(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("there is no launcher for this system yet")
	}
	data := t.TempDir()
	launcher := browserbridge.Launcher{Binary: os.Args[0], Dir: filepath.Join(t.TempDir(), "sessions"), Env: append(os.Environ(), chromeEnv+"=1")}
	b := newBrowsers(t.Context(), data, launcher, func(string) string { return "" })
	t.Cleanup(b.close)
	control := browserbridge.UntilRevoked()
	grant, err := b.isolated.Grants.Create(t.Context(), browserbridge.NewGrant{Origins: []string{shop}, Control: control})
	if err != nil {
		t.Fatal(err)
	}
	f := newFort(t, b)
	if id := f.device(true); id != grant.ID {
		t.Fatal(id)
	}
	if d, _ := b.List(); d[0].SessionOnly || d[0].Browser == nil {
		t.Error("a standing grant can't have an allow-list")
	}
	begin := func() (*browserbridge.Client, *agentConn) {
		t.Helper()
		conn := f.open()
		c, err := browserbridge.Connect(conn)
		if err != nil || c.Hello.GetTargetOrigin() != shop {
			t.Fatal(c, err)
		}
		return c, conn
	}
	c, conn := begin()
	if a := within(t, do(c, "r1", navigate(shop+"/cart")), "answer"); a.err != nil || a.Response.GetActionOk().GetTargetOrigin() != shop {
		t.Fatalf("%+v", a)
	}
	if a := within(t, do(c, "r2", navigate(pay)), "answer"); a.err != nil || a.Response.GetError().GetCode() != browserbridge.CodeOriginApprovalRequired {
		t.Fatalf("%+v", a)
	}
	session, first := b.isolated.Session(grant.ID), c.Hello.GetSessionGeneration()

	// The lease ends; the next one gets the same tab.
	f.revoke()
	if why := within(t, conn.closed, "close"); why != string(devicebridge.EOF) {
		t.Error(why)
	}
	c, conn = begin()
	if b.isolated.Session(grant.ID) != session || c.Hello.GetSessionGeneration() <= first {
		t.Error("another tab, or an old generation")
	}
	ended := func(want browserbridge.ErrorCode, why devicebridge.CloseReason) {
		t.Helper()
		var end *browserbridge.Error
		if _, err := c.Receive(); !errors.As(err, &end) || end.Code != want {
			t.Error(err)
		}
		if got := within(t, conn.closed, "close"); got != string(why) {
			t.Error(got)
		}
	}
	session.Stop()
	ended(browserbridge.CodeCancelled, devicebridge.EOF)
	session.Resume()

	// The user closes the browser: the grant stays, and opens a new one.
	b.isolated.End(grant.ID)
	c, conn = begin()
	if b.isolated.Session(grant.ID) == session {
		t.Error("the old tab")
	}
	if err := b.remove(t.Context(), devicebridge.BrowserLocalID(grant.ID)); err != nil {
		t.Fatal(err)
	}
	ended(browserbridge.CodeCancelled, devicebridge.EOF)
	f.device(false)
}

func TestGrantsAsDevices(t *testing.T) {
	b := newBrowsers(t.Context(), t.TempDir(), browserbridge.Launcher{Binary: filepath.Join(t.TempDir(), "missing"), Dir: filepath.Join(t.TempDir(), "sessions")}, nil)
	defer b.close()
	for want, control := range map[string]browserbridge.Policy{
		"for this session": browserbridge.ThisSession(), "for ten years": browserbridge.UntilTime(time.Now().AddDate(10, 0, 0)), "over": browserbridge.UntilTime(time.Now().Add(-time.Second)),
	} {
		g, err := b.isolated.Grants.Create(t.Context(), browserbridge.NewGrant{Origins: []string{shop}, Control: control})
		if err != nil {
			t.Fatal(err)
		}
		id := devicebridge.BrowserLocalID(g.ID)
		d, _ := b.List()
		if (len(d) == 1) != (want != "over") || len(d) == 1 && (d[0].LocalID != id || d[0].SessionOnly || d[0].Browser.Term != string(control.Term) || !d[0].Browser.ExpiresAt.Equal(control.ExpiresAt)) {
			t.Errorf("%s: %+v", want, d)
		}
		_, err = b.Open(t.Context(), id)
		if errors.Is(err, devicebridge.ErrNotAttached) != (want == "over") || err == nil {
			t.Errorf("%s: %v", want, err)
		}
		if err := b.isolated.Revoke(t.Context(), g.ID); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := b.Open(t.Context(), devicebridge.BrowserLocalID("tab_x")); !errors.Is(err, devicebridge.ErrNotAttached) {
		t.Error(err)
	}
}

// The list tells the browsers apart, and the page can remove one of them.
func TestThePageListsAndRemovesBrowsers(t *testing.T) {
	a := parts(t)
	if slices.Contains(a.host.Bootstrap().Capabilities, removeBrowser) != hasIsolatedBrowsers {
		t.Errorf("%s offered: %t", removeBrowser, !hasIsolatedBrowsers)
	}
	if !hasIsolatedBrowsers {
		return
	}
	grants := a.browsers.isolated.Grants
	create := func(n browserbridge.NewGrant) string {
		t.Helper()
		g, err := grants.Create(t.Context(), n)
		if err != nil {
			t.Fatal(err)
		}
		return devicebridge.BrowserLocalID(g.ID)
	}
	end := time.Date(2099, 1, 31, 18, 30, 0, 0, time.UTC)
	want := map[string]string{
		create(browserbridge.NewGrant{Origins: []string{shop, pay}}):                                   `{"origins":["https://shop.example","https://pay.example"],"allow_any_origin":false,"term":"session"}`,
		create(browserbridge.NewGrant{AllowAnyOrigin: true, Control: browserbridge.UntilTime(end)}):    `{"origins":[],"allow_any_origin":true,"term":"until","expires_at":"2099-01-31T18:30:00Z"}`,
		create(browserbridge.NewGrant{Origins: []string{shop}, Control: browserbridge.UntilRevoked()}): `{"origins":["https://shop.example"],"allow_any_origin":false,"term":"until_revoked"}`,
	}
	list := func() []devicebridge.LocalDevice {
		t.Helper()
		devices, err := a.browsers.List()
		if err != nil || len(devices) != len(want) {
			t.Fatalf("%+v, %v", devices, err)
		}
		return devices
	}
	for _, d := range list() {
		if got, _ := json.Marshal(d.Browser); string(got) != want[d.LocalID] || d.SessionOnly {
			t.Errorf("%s, session only %t, want %s", got, d.SessionOnly, want[d.LocalID])
		}
	}

	remove := func(args string) error {
		_, err := a.answer(t.Context(), removeBrowser, json.RawMessage(args))
		return err
	}
	for _, args := range []string{``, `{}`, `{"localId":"browser:bgr_x"}`, `{"localId":"usb:A"}`, `{"localId":"browser:tab_1"}`} {
		if remove(args) == nil {
			t.Errorf("removed %s", args)
		}
	}
	list()
	for id := range want {
		args := fmt.Sprintf(`{"localId":%q}`, id)
		if err := remove(args); err != nil {
			t.Fatal(err)
		}
		delete(want, id)
		for _, d := range list() {
			if want[d.LocalID] == "" {
				t.Errorf("%s is still there", d.LocalID)
			}
		}
		if remove(args) == nil {
			t.Error("removed twice")
		}
	}
	// Also after a restart.
	if saved, err := (browserbridge.GrantFile{Path: filepath.Join(a.at.data, grantsFile)}).Load(t.Context()); err != nil || len(saved) != 0 {
		t.Errorf("%+v, %v", saved, err)
	}
}

// Settings tells isolated browsers apart by a number that stays with each.
func TestIsolatedBrowsersHaveNumbers(t *testing.T) {
	data := t.TempDir()
	start := func() *browsers {
		return newBrowsers(t.Context(), data, browserbridge.Launcher{Binary: filepath.Join(t.TempDir(), "missing"), Dir: filepath.Join(t.TempDir(), "sessions")}, nil)
	}
	b := start()
	add := func() string {
		t.Helper()
		g, err := b.isolated.Grants.Create(t.Context(), browserbridge.NewGrant{Origins: []string{shop}, Control: browserbridge.UntilRevoked()})
		if err != nil {
			t.Fatal(err)
		}
		return g.ID
	}
	check := func(want map[string]string) {
		t.Helper()
		got := map[string]string{}
		devices, _ := b.List()
		for _, d := range devices {
			got[d.Serial] = d.Label
		}
		if !maps.Equal(got, want) {
			t.Errorf("got %v, want %v", got, want)
		}
	}
	first, second, third := add(), add(), add()
	check(map[string]string{first: "Browser 1", second: "Browser 2", third: "Browser 3"})
	if err := b.isolated.Revoke(t.Context(), first); err != nil {
		t.Fatal(err)
	}
	b.close()
	b = start()
	defer func() { b.close() }()
	check(map[string]string{second: "Browser 2", third: "Browser 3"})
	fourth := add()
	check(map[string]string{fourth: "Browser 1", second: "Browser 2", third: "Browser 3"})
}

func TestRegisterHost(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("it writes to the user's registry")
	}
	privateHome(t)
	if err := registerHost("abcdefghijklmnopabcdefghijklmnop"); err != nil {
		t.Fatal(err)
	}
	i, err := nativemessaging.NewInstaller()
	if err != nil {
		t.Fatal(err)
	}
	self, _ := os.Executable()
	for _, p := range i.Places() {
		var m struct{ Path string }
		text, err := os.ReadFile(p.File)
		if json.Unmarshal(text, &m); err != nil || m.Path != self {
			t.Errorf("%s: %s %v", p.Browser, text, err)
		}
	}
	if err := registerHost(""); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(i.Places()[0].File); !errors.Is(err, os.ErrNotExist) {
		t.Error("still there:", err)
	}
}
