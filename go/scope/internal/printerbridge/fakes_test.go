// SPDX-License-Identifier: Apache-2.0

package printerbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/Work-Fort/Replicator/pkg/driver/cc2"
	"github.com/gorilla/websocket"
	mochi "github.com/mochi-mqtt/server/v2"
	"github.com/mochi-mqtt/server/v2/listeners"
	"github.com/mochi-mqtt/server/v2/packets"
)

const (
	testSerial = "F01TESTSERIAL01"
	testCode   = "Ab3dEfGh"
	testFort   = "team"
)

// The printer's methods.
const (
	mStatus        = 1002
	mEmergencyStop = 1007
	mStart         = 1020
	mPause         = 1021
	mCancel        = 1022
	mResume        = 1023
	mAutoRefill    = 2004
)

// fakePrinter is a Centauri Carbon 2 on 127.0.0.1: discovery, MQTT and uploads.
type fakePrinter struct {
	mqtt                          *mochi.Server
	udpPort, mqttPort, uploadPort int

	mu      sync.Mutex
	serial  string // what discovery answers; "": nothing
	code    string // the access code that it takes
	status  map[string]any
	silent  map[int]bool // methods without an answer
	methods []int        // asked for, without the status
	logins  int
	uploads bytes.Buffer
	tokens  []string
	conns   accepted
}

// accepted are the connections whose access code a printer took. Mochi's own list has one
// only some time after that, and a kick in between would miss it. The printer's mu guards it.
type accepted []*mochi.Client

func (a *accepted) stop() {
	for _, c := range *a {
		c.Stop(errors.New("gone"))
	}
	*a = nil
}

// mqttListener has every connection end before mochi waits for them. Mochi v2.7.9 counts one
// only in the connection's own goroutine, so with its own listener a connection that comes
// in while the server closes is a data race, or one that Close waits for forever.
type mqttListener struct {
	net.Listener
	served chan struct{} // closed once nothing is accepted anymore
	conns  []net.Conn    // Serve's until then
	work   sync.WaitGroup
}

func newMQTTListener(ln net.Listener) *mqttListener {
	return &mqttListener{Listener: ln, served: make(chan struct{})}
}

func (l *mqttListener) Init(*slog.Logger) error { return nil }
func (l *mqttListener) ID() string              { return "t" }
func (l *mqttListener) Address() string         { return l.Addr().String() }
func (l *mqttListener) Protocol() string        { return l.Addr().Network() }

func (l *mqttListener) Serve(establish listeners.EstablishFn) {
	defer close(l.served)
	for {
		c, err := l.Accept()
		if err != nil {
			return
		}
		l.conns = append(l.conns, c)
		l.work.Go(func() { establish(l.ID(), c) })
	}
}

func (l *mqttListener) Close(closeClients listeners.CloseFn) {
	l.Listener.Close()
	<-l.served
	closeClients(l.ID())
	for _, c := range l.conns { // also those that are no clients yet
		c.Close()
	}
	l.work.Wait()
}

type loginHook struct {
	mochi.HookBase
	p *fakePrinter
}

func (h *loginHook) ID() string { return "login" }
func (h *loginHook) Provides(b byte) bool {
	return b == mochi.OnConnectAuthenticate || b == mochi.OnACLCheck
}
func (h *loginHook) OnACLCheck(*mochi.Client, string, bool) bool { return true }
func (h *loginHook) OnConnectAuthenticate(c *mochi.Client, pk packets.Packet) bool {
	h.p.mu.Lock()
	defer h.p.mu.Unlock()
	h.p.logins++
	if string(pk.Connect.Password) != h.p.code {
		return false
	}
	h.p.conns = append(h.p.conns, c)
	return true
}

func newFakePrinter(t *testing.T) *fakePrinter {
	t.Helper()
	p := &fakePrinter{serial: testSerial, code: testCode, silent: map[int]bool{}, status: map[string]any{
		"machine_status": map[string]any{"status": 1, "sub_status": 0}, "heater_bed": map[string]any{"temperature": 21.5, "target": 0}}}
	udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { udp.Close() })
	p.udpPort = udp.LocalAddr().(*net.UDPAddr).Port
	go func() {
		buf := make([]byte, 2048)
		for {
			n, from, err := udp.ReadFrom(buf)
			if err != nil {
				return
			}
			if bytes.Contains(buf[:n], []byte(testCode)) {
				t.Error("discovery carried the access code")
			}
			p.mu.Lock()
			sn := p.serial
			p.mu.Unlock()
			if sn != "" {
				udp.WriteTo(fmt.Appendf(nil, `{"id":0,"result":{"host_name":"Workshop","machine_model":"Centauri Carbon 2","sn":%q,"token_status":1,"lan_status":1}}`, sn), from)
			}
		}
	}()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p.mqttPort = ln.Addr().(*net.TCPAddr).Port
	p.mqtt = mochi.New(&mochi.Options{InlineClient: true, Logger: slog.New(slog.DiscardHandler)})
	for _, err := range []error{p.mqtt.AddHook(&loginHook{p: p}, nil), p.mqtt.AddListener(newMQTTListener(ln)), p.mqtt.Serve(),
		p.mqtt.Subscribe("elegoo/+/api_register", 1, p.onRegister),
		p.mqtt.Subscribe("elegoo/+/+/api_request", 2, p.onRequest)} {
		if err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() { p.mqtt.Close() })

	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		p.mu.Lock()
		p.tokens = append(p.tokens, r.Header.Get("X-Token"))
		p.uploads.Write(b)
		p.mu.Unlock()
		io.WriteString(w, `{"error_code":0}`)
	}))
	t.Cleanup(up.Close)
	p.uploadPort = up.Listener.Addr().(*net.TCPAddr).Port
	return p
}

// publish answers what came in on the topic to, which has the serial number.
func (p *fakePrinter) publish(to, topic string, v any) {
	b, _ := json.Marshal(v)
	go p.mqtt.Publish("elegoo/"+strings.Split(to, "/")[1]+"/"+topic, b, false, 1)
}

func (p *fakePrinter) onRegister(_ *mochi.Client, _ packets.Subscription, pk packets.Packet) {
	var m map[string]string
	json.Unmarshal(pk.Payload, &m)
	p.publish(pk.TopicName, m["request_id"]+"/register_response", map[string]string{"client_id": m["client_id"], "error": "ok"})
}

func (p *fakePrinter) onRequest(_ *mochi.Client, _ packets.Subscription, pk packets.Packet) {
	answer := strings.Split(pk.TopicName, "/")[2] + "/api_response"
	var in struct {
		Type   string
		ID     int64
		Method int
	}
	json.Unmarshal(pk.Payload, &in)
	if in.Type == "PING" {
		p.publish(pk.TopicName, answer, map[string]string{"type": "PONG"})
		return
	}
	result := map[string]any{"error_code": 0}
	p.mu.Lock()
	silent := p.silent[in.Method]
	switch in.Method {
	case mStatus:
		maps.Copy(result, p.status)
	case mEmergencyStop, mStart, mPause, mCancel, mResume, mAutoRefill:
		p.methods = append(p.methods, in.Method)
	}
	p.mu.Unlock()
	if !silent {
		p.publish(pk.TopicName, answer, map[string]any{"id": in.ID, "method": in.Method, "result": result})
	}
}

// kick ends the printer's connections.
func (p *fakePrinter) kick() { p.set(p.conns.stop) }

func (p *fakePrinter) set(f func()) { p.mu.Lock(); defer p.mu.Unlock(); f() }

// written is every command that got to the printer, and the bytes of uploads.
func (p *fakePrinter) written() (methods []int, uploaded string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]int{}, p.methods...), p.uploads.String()
}

// object is a frame, which the tests read and write as plain JSON: that is the contract.
type object = map[string]any

// at is the value at a path of keys, or nil.
func at(o any, path ...string) any {
	for _, k := range path {
		m, _ := o.(map[string]any)
		o = m[k]
	}
	return o
}

// fakeFort is the Replicator of a fort.
type fakeFort struct {
	t   *testing.T
	url string

	mu                   sync.Mutex
	refuse               int // the close code for the next hellos
	links                []*fakeLink
	signedOut, noService bool
	dials                int
	raw                  strings.Builder // everything that was ever received
	headers              []http.Header
}

// fakeLink is one connection.
type fakeLink struct {
	f       *fakeFort
	ws      *websocket.Conn
	session string
	gone    chan struct{}

	mu     sync.Mutex
	frames []object
	code   int
}

func newFakeFort(t *testing.T) *fakeFort {
	f := &fakeFort{t: t}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := (&websocket.Upgrader{}).Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		f.mu.Lock()
		l := &fakeLink{f: f, ws: ws, session: fmt.Sprintf("bws_%d", len(f.links)+1), gone: make(chan struct{})}
		refuse := f.refuse
		f.mu.Unlock()
		defer close(l.gone)
		if !l.read() {
			return
		}
		if refuse != 0 {
			ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(refuse, "x"), time.Now().Add(time.Second))
			l.read()
			return
		}
		l.send(object{"welcome": object{"ws_session_id": l.session, "printer_id": at(l.all()[0], "hello", "printer_id"), "connection_generation": "7"}})
		f.mu.Lock()
		f.links = append(f.links, l)
		f.mu.Unlock()
		for l.read() {
		}
	}))
	t.Cleanup(srv.Close)
	f.url = "ws" + strings.TrimPrefix(srv.URL, "http")
	return f
}

func (l *fakeLink) read() bool {
	_, b, err := l.ws.ReadMessage()
	l.mu.Lock()
	defer l.mu.Unlock()
	if err != nil {
		var closed *websocket.CloseError
		if errors.As(err, &closed) {
			l.code = closed.Code
		}
		return false
	}
	var o object
	if json.Unmarshal(b, &o) != nil || len(o) != 1 {
		l.f.t.Errorf("not one payload: %s", b)
	}
	l.frames = append(l.frames, o)
	l.f.mu.Lock()
	l.f.raw.Write(b)
	l.f.mu.Unlock()
	return true
}

func (l *fakeLink) send(o object) {
	b, _ := json.Marshal(o)
	l.mu.Lock()
	defer l.mu.Unlock()
	l.ws.WriteMessage(websocket.TextMessage, b)
}

func (l *fakeLink) all() []object {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]object{}, l.frames...)
}

// last is the last frame of a kind, or nil.
func (l *fakeLink) last(kind string) any {
	frames := l.all()
	for i := len(frames) - 1; i >= 0; i-- {
		if p := frames[i][kind]; p != nil {
			return p
		}
	}
	return nil
}

// gen is the bridge's number of the connection to the printer, as last told.
func (l *fakeLink) gen() any { return at(l.last("link_update"), "local_link_gen") }

// command sends a verb for the connection there is now. over changes the command.
func (l *fakeLink) command(id, verb string, args object, over object) {
	c := object{"command_id": id, "ws_session_id": l.session, "local_link_gen": l.gen(), "connection_generation": "7", verb: args}
	maps.Copy(c, over)
	l.send(object{"command": c})
}

func (l *fakeLink) reply(id string) any {
	for _, f := range l.all() {
		if r := f["command_reply"]; at(r, "command_id") == id {
			return r
		}
	}
	return nil
}

// outcome waits for a reply, and is its outcome and reason without what both begin with.
func (l *fakeLink) outcome(id string) string {
	l.f.t.Helper()
	eventually(l.f.t, "a reply to "+id, func() bool { return l.reply(id) != nil })
	r := l.reply(id)
	out := strings.TrimPrefix(fmt.Sprint(at(r, "outcome")), "BRIDGE_COMMAND_OUTCOME_")
	if why := at(r, "not_sent_reason"); why != nil {
		out += " " + strings.TrimPrefix(fmt.Sprint(why), "BRIDGE_NOT_SENT_REASON_")
	}
	return out
}

func eventually(t *testing.T, what string, f func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(5 * time.Millisecond) {
		if f() {
			return
		}
	}
	t.Fatalf("timed out waiting for %s", what)
}

// memory is a keychain.
type memory struct {
	mu sync.Mutex
	m  map[string]string
}

func (s *memory) Get(k string) (string, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.m[k]
	return v, ok, nil
}
func (s *memory) Set(k, v string) error { s.mu.Lock(); defer s.mu.Unlock(); s.m[k] = v; return nil }
func (s *memory) Delete(k string) error { s.mu.Lock(); defer s.mu.Unlock(); delete(s.m, k); return nil }

// rig is a bridge with one paired printer, id, and a fort.
type rig struct {
	*Bridge
	t       *testing.T
	id, dir string
	printer *fakePrinter
	fort    *fakeFort
	secrets *memory
	log     *syncBuffer

	mu     sync.Mutex
	events []Status
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(b []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(b)
}
func (s *syncBuffer) String() string { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

func (r *rig) options() Options {
	f := r.fort
	return Options{Dir: r.dir, Secrets: r.secrets, Log: slog.New(slog.NewTextHandler(r.log, &slog.HandlerOptions{Level: slog.LevelDebug})),
		SignedIn:   func(context.Context, string) bool { f.mu.Lock(); defer f.mu.Unlock(); return !f.signedOut },
		HasService: func(context.Context, string) bool { f.mu.Lock(); defer f.mu.Unlock(); return !f.noService },
		Dial: func(ctx context.Context, fort string) (*websocket.Conn, error) {
			if fort != testFort {
				r.t.Errorf("dialed %q", fort)
			}
			f.mu.Lock()
			f.dials++
			f.mu.Unlock()
			ws, _, err := websocket.DefaultDialer.DialContext(ctx, f.url, nil)
			return ws, err
		},
		Emit: func(event string, detail any) {
			r.mu.Lock()
			defer r.mu.Unlock()
			if event == StatusEvent {
				r.events = append(r.events, detail.(Status))
			}
		},
		timing: timing{find: 200 * time.Millisecond, listen: 200 * time.Millisecond, try: 3 * time.Second, retry: 20 * time.Millisecond, display: 50 * time.Millisecond, same: time.Hour, beat: 10 * time.Second, silence: 20 * time.Second,
			minBackoff: 10 * time.Millisecond, maxBackoff: 50 * time.Millisecond, healthy: time.Hour, recheck: 20 * time.Millisecond},
		driver: cc2.Config{ReconnectInterval: 20 * time.Millisecond, ProbeTimeout: 300 * time.Millisecond, MQTTPort: r.printer.mqttPort, HTTPPort: r.printer.uploadPort,
			StatusRefresh: 100 * time.Millisecond, Discovery: cc2.DiscoverOptions{Port: r.printer.udpPort, Targets: []string{"127.0.0.1"}}}}
}

func newRig(t *testing.T) *rig {
	t.Helper()
	t.Parallel() // each has its own ports
	r := &rig{t: t, dir: t.TempDir(), printer: newFakePrinter(t), fort: newFakeFort(t), secrets: &memory{m: map[string]string{}}, log: &syncBuffer{}}
	r.Bridge = New(r.options())
	r.run()
	if err := r.Add(t.Context(), "127.0.0.1", "Workshop", testCode); err != nil {
		t.Fatal(err)
	}
	r.id = r.Status().Printers[0].ID
	return r
}

func (r *rig) run() {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); r.Run(ctx) }()
	eventually(r.t, "the bridge to run", func() bool { r.Bridge.mu.Lock(); defer r.Bridge.mu.Unlock(); return r.Bridge.ctx != nil })
	r.t.Cleanup(func() { cancel(); <-done })
}

// link is the connection with that number, from 1, once Replicator knows how the printer is.
func (r *rig) link(n int) *fakeLink {
	r.t.Helper()
	var l *fakeLink
	eventually(r.t, fmt.Sprintf("connection %d", n), func() bool {
		r.fort.mu.Lock()
		if len(r.fort.links) >= n {
			l = r.fort.links[n-1]
		}
		r.fort.mu.Unlock()
		return l != nil && at(l.last("link_update"), "link", "phase") == "LINK_PHASE_UP" && l.last("telemetry") != nil
	})
	return l
}

func (r *rig) must(err error) {
	r.t.Helper()
	if err != nil {
		r.t.Fatal(err)
	}
}

// share connects the printer, with control or without.
func (r *rig) share(control bool, storage ...string) *fakeLink {
	r.t.Helper()
	r.must(r.Share(r.id, testFort))
	if control {
		r.must(r.AllowControl(r.id, testFort, storage))
	}
	l := r.link(1)
	eventually(r.t, "control to be told", func() bool { return (at(l.last("link_update"), "allow_control") == true) == control })
	return l
}

func (r *rig) state(want State) {
	r.t.Helper()
	eventually(r.t, "the state "+string(want), func() bool { return r.Status().Printers[0].State == want })
}

// printerUp waits for the connection to the printer, whatever the fort says: state can have
// the fort's refusal while the driver still connects.
func (r *rig) printerUp() {
	r.t.Helper()
	eventually(r.t, "the connection to the printer", func() bool {
		r.Bridge.mu.Lock()
		l := r.lines[r.id]
		r.Bridge.mu.Unlock()
		if l == nil {
			return false
		}
		l.mu.Lock()
		defer l.mu.Unlock()
		return l.local == Connected
	})
}
