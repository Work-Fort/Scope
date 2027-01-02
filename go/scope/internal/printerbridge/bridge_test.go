// SPDX-License-Identifier: Apache-2.0

package printerbridge

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

const (
	attempt  = "attempt_01234567-89ab-4def-8123-456789abcdef"
	filename = attempt + ".gcode"
	gcode    = "G28\nG1 X10\n"
)

func digest(s string) string { h := sha256.Sum256([]byte(s)); return hex.EncodeToString(h[:]) }

// verbs are all seven, with arguments that are fine but for the upload's link.
func verbs(link string) map[string]object {
	return map[string]object{
		"upload":          {"attempt_id": attempt, "filename": filename, "printable_sha256": digest(gcode), "size_bytes": fmt.Sprint(len(gcode)), "download_url": link},
		"set_auto_refill": {"enabled": true},
		"start":           {"attempt_id": attempt, "filename": filename, "options": object{"bed_type": "Textured PEI Plate"}},
		"pause":           {}, "resume": {}, "cancel": {}, "emergency_stop": {},
	}
}

// storage is where a fort keeps its files. It notes what it is asked with.
type storage struct {
	*httptest.Server
	mu   sync.Mutex
	got  []http.Header
	hold chan struct{} // if set, the files wait for it
}

func newStorage(t *testing.T) *storage {
	s := &storage{}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		s.got = append(s.got, r.Header)
		hold := s.hold
		s.mu.Unlock()
		if hold != nil {
			select {
			case <-hold:
			case <-r.Context().Done():
			}
		}
		switch r.URL.Path {
		case "/moved":
			http.Redirect(w, r, "http://127.0.0.2:9/file", http.StatusFound)
		case "/other":
			w.Write([]byte(strings.Repeat("x", len(gcode))))
		default:
			http.SetCookie(w, &http.Cookie{Name: "a", Value: "b"})
			w.Write([]byte(gcode))
		}
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *storage) address() string      { return strings.TrimPrefix(s.URL, "http://") }
func (s *storage) asked() []http.Header { s.mu.Lock(); defer s.mu.Unlock(); return slices.Clone(s.got) }

// nothingWritten fails if the printer ever got a command or a byte of a file.
func (r *rig) nothingWritten() {
	r.t.Helper()
	if methods, uploaded := r.printer.written(); len(methods) != 0 || uploaded != "" {
		r.t.Errorf("the printer got %v and %q", methods, uploaded)
	}
}

// Replicator can ask for the seven verbs and nothing else, and can't make this computer
// connect to an address on the user's network.
func TestPrinterBridgeTypedCommandsNoArbitraryLAN(t *testing.T) {
	r := newRig(t)
	store := newStorage(t)
	l := r.share(true)

	for id, c := range map[string]object{
		"move":      {"move_axis": object{"x": 10}},
		"heat":      {"set_temperature": object{"bed": 100}},
		"history":   {"delete_history": object{}},
		"http":      {"http_request": object{"url": "http://192.168.1.1/"}},
		"mqtt":      {"publish": object{"topic": "x", "payload": "y"}},
		"no verb":   {},
		"more":      {"pause": object{"host": "192.168.1.1"}},
		"beside":    {"pause": object{}, "host": "192.168.1.1"},
		"an option": {"start": object{"attempt_id": attempt, "filename": filename, "options": object{"bed_type": "a", "skip_checks": true}}},
	} {
		c["command_id"], c["ws_session_id"], c["local_link_gen"] = id, l.session, l.gen()
		l.send(object{"command": c})
		if got := l.outcome(id); got != "NOT_SENT" {
			t.Errorf("%s: %s", id, got)
		}
	}

	_, port, _ := net.SplitHostPort(store.address())
	links := []string{store.URL + "/file", "http://localhost:" + port + "/file", "http://10.0.0.1/file", "http://172.16.0.1/file", "http://192.168.1.1/file",
		"http://169.254.169.254/file", "http://100.64.0.1/file", "http://0.0.0.0:" + port + "/file", "http://[::1]:" + port + "/file",
		"http://[::ffff:127.0.0.1]:" + port + "/file", "http://[fe80::1]/file", "http://[fd00::1]/file"}
	for i, link := range links {
		id := fmt.Sprint("link ", i)
		l.command(id, "upload", verbs(link)["upload"], nil)
		if got := l.outcome(id); got != "NOT_SENT UNTRUSTED_STORAGE" {
			t.Errorf("%s: %s", link, got)
		}
	}
	for i, link := range []string{"file:///etc/passwd", "gopher://192.168.1.1/", "http://me:pw@storage.example/file", "", "//192.168.1.1/file"} {
		id := fmt.Sprint("bad ", i)
		l.command(id, "upload", verbs(link)["upload"], nil)
		if got := l.outcome(id); got != "NOT_SENT" {
			t.Errorf("%q: %s", link, got)
		}
	}
	if n := len(store.asked()); n != 0 {
		t.Errorf("%d requests to an address on the network", n)
	}
	if !r.Status().Printers[0].UntrustedStorage {
		t.Error("the user isn't told that the storage is not trusted")
	}
	r.nothingWritten()

	// A frame that is none ends the connection, and nothing of it is logged.
	l.send(object{"command": "http://192.168.1.77/secret"})
	<-l.gone
	r.link(2)
	if strings.Contains(r.log.String(), "192.168.1.77") {
		t.Error("the log has the frame")
	}
	r.nothingWritten()
}

func TestPrinterBridgeReadOnlyRefusesAllMutations(t *testing.T) {
	r := newRig(t)
	store := newStorage(t)
	if s := r.Status().Printers[0]; s.Shared || s.AllowControl || s.State != Off {
		t.Fatalf("at first: %+v", s)
	}
	l := r.share(false)
	if at(l.all()[0], "hello", "allow_control") == true {
		t.Error("the hello allows control")
	}
	refused := func(l *fakeLink, round string) {
		t.Helper()
		for verb, args := range verbs(store.URL + "/file") {
			l.command(round+verb, verb, args, nil)
			if got := l.outcome(round + verb); got != "NOT_SENT READ_ONLY" {
				t.Errorf("%s%s: %s", round, verb, got)
			}
		}
		r.nothingWritten()
		if len(store.asked()) != 0 {
			t.Error("a file was downloaded for a read-only printer")
		}
	}
	refused(l, "1 ")
	r.state(Connected)

	// Only for the fort that the user was asked about.
	if err := r.AllowControl(r.id, "other", nil); !errors.Is(err, ErrNotShared) {
		t.Errorf("for another fort: %v", err)
	}
	refused(l, "2 ")
	r.must(r.AllowControl(r.id, testFort, []string{store.address()}))
	for _, verb := range []string{"upload", "set_auto_refill", "pause", "resume", "cancel", "start", "emergency_stop"} {
		l.command("3 "+verb, verb, verbs(store.URL + "/file")[verb], nil)
		if got := l.outcome("3 " + verb); got != "ACCEPTED" {
			t.Errorf("%s with control: %s", verb, got)
		}
	}
	methods, uploaded := r.printer.written()
	if want := []int{mAutoRefill, mPause, mResume, mCancel, mStart, mEmergencyStop}; !slices.Equal(methods, want) || uploaded != gcode {
		t.Errorf("the printer got %v and %q", methods, uploaded)
	}

	r.must(r.DenyControl(r.id))
	l.command("4", "emergency_stop", object{}, nil)
	if got := l.outcome("4"); got != "NOT_SENT READ_ONLY" {
		t.Errorf("after control was taken back: %s", got)
	}
	eventually(t, "Replicator to hear it", func() bool { return at(l.last("link_update"), "allow_control") != true })

	// Sharing again, also with the same fort, starts read-only.
	r.must(r.AllowControl(r.id, testFort, nil))
	r.must(r.Unshare(r.id))
	r.must(r.Share(r.id, testFort))
	if s := r.Status().Printers[0]; s.AllowControl {
		t.Errorf("shared again: %+v", s)
	}
	l = r.link(2)
	l.command("5", "pause", object{}, nil)
	if got := l.outcome("5"); got != "NOT_SENT READ_ONLY" {
		t.Errorf("shared again: %s", got)
	}
}

// Another device at the printer's address gets nothing, above all not the access code.
func TestBridgeChangedEndpointNoSecret(t *testing.T) {
	r := newRig(t)
	l := r.share(true)
	was := l.gen()
	r.printer.set(func() { r.printer.serial, r.printer.logins = "F01ANOTHERONE99", 0 })
	r.printer.kick()
	r.state(PrinterChanged)
	eventually(t, "the connection to be down", func() bool {
		return at(l.last("link_update"), "link", "phase") == "LINK_PHASE_DOWN" && l.gen() != was
	})
	for _, gen := range []any{was, l.gen()} {
		id := fmt.Sprint("start ", gen)
		l.command(id, "start", verbs("")["start"], object{"local_link_gen": gen})
		if got := l.outcome(id); !strings.HasPrefix(got, "NOT_SENT ") {
			t.Errorf("generation %v: %s", gen, got)
		}
	}
	time.Sleep(100 * time.Millisecond) // a few attempts more
	r.printer.set(func() {
		if r.printer.logins != 0 || len(r.printer.tokens) != 0 {
			t.Errorf("the other device got %d logins and %d uploads", r.printer.logins, len(r.printer.tokens))
		}
	})
	r.nothingWritten()

	// Nothing that answers isn't the printer either.
	r.printer.set(func() { r.printer.serial = "" })
	r.state(PrinterOffline)
	r.printer.set(func() {
		if r.printer.logins != 0 {
			t.Error("an address that says nothing got the access code")
		}
	})
	r.printer.set(func() { r.printer.serial = testSerial })
	r.state(Connected)
	if got := l.gen(); got == was {
		t.Errorf("the same generation %v again", got)
	}
}

// Files come from a private address only if the user typed that storage, and are for one
// attempt and one name.
func TestBridgePrivateStoreOptInAndArtifactBinding(t *testing.T) {
	r := newRig(t)
	store := newStorage(t)
	l := r.share(true, "http://storage.invalid", store.address())
	try := func(id string, change object) string {
		t.Helper()
		args := verbs(store.URL + "/file")["upload"]
		for k, v := range change {
			args[k] = v
		}
		l.command(id, "upload", args, nil)
		return l.outcome(id)
	}
	for id, x := range map[string]struct {
		change object
		want   string
	}{
		"another name":      {object{"filename": "other.gcode"}, "NOT_SENT"},
		"a path":            {object{"filename": "../" + filename}, "NOT_SENT"},
		"another attempt":   {object{"attempt_id": "attempt_11111111-89ab-4def-8123-456789abcdef"}, "NOT_SENT"},
		"no digest":         {object{"printable_sha256": ""}, "NOT_SENT"},
		"another file":      {object{"download_url": store.URL + "/other"}, "NOT_SENT SHA256_MISMATCH"},
		"too large":         {object{"size_bytes": fmt.Sprint(len(gcode) - 1)}, "NOT_SENT SHA256_MISMATCH"},
		"too small":         {object{"size_bytes": fmt.Sprint(len(gcode) + 1)}, "NOT_SENT DOWNLOAD_FAILED"},
		"moved to a device": {object{"download_url": store.URL + "/moved"}, "NOT_SENT UNTRUSTED_STORAGE"},
	} {
		if got := try(id, x.change); got != x.want {
			t.Errorf("%s: %s, want %s", id, got, x.want)
		}
	}
	r.nothingWritten()
	if got := try("fine", nil); got != "ACCEPTED" {
		t.Fatalf("the right file: %s", got)
	}
	if _, uploaded := r.printer.written(); uploaded != gcode {
		t.Errorf("the printer got %q", uploaded)
	}
	for _, h := range store.asked() {
		for _, k := range []string{"Authorization", "Cookie", "Referer", "X-Token"} {
			if h.Get(k) != "" {
				t.Errorf("the storage got %s", k)
			}
		}
	}

	// Control that ends during the download ends the upload before its first byte.
	hold := make(chan struct{})
	store.mu.Lock()
	store.hold = hold
	n := len(store.got)
	store.mu.Unlock()
	r.printer.set(func() { r.printer.uploads.Reset() })
	l.command("late", "upload", verbs(store.URL + "/file")["upload"], nil)
	eventually(t, "the download", func() bool { return len(store.asked()) > n })
	r.must(r.DenyControl(r.id))
	close(hold)
	if got := l.outcome("late"); got != "NOT_SENT READ_ONLY" {
		t.Errorf("control ended during the download: %s", got)
	}
	r.nothingWritten()
}

func TestPrinterBridgeGenerationAndDispatchUnknownFence(t *testing.T) {
	r := newRig(t)
	store := newStorage(t)
	l := r.share(true, store.address())
	start := verbs("")["start"]
	for id, over := range map[string]object{
		"an earlier session": {"ws_session_id": "bws_0"}, "no session": {"ws_session_id": ""},
		"an earlier link": {"local_link_gen": "1"}, "a later link": {"local_link_gen": "99"},
	} {
		l.command(id, "start", start, over)
		if got := l.outcome(id); got != "NOT_SENT GENERATION_MISMATCH" {
			t.Errorf("%s: %s", id, got)
		}
	}
	r.nothingWritten()

	// Never twice.
	l.command("once", "pause", object{}, nil)
	l.outcome("once")
	l.command("once", "start", start, nil)
	l.command("after", "resume", object{}, nil)
	l.outcome("after")
	if methods, _ := r.printer.written(); !slices.Equal(methods, []int{mPause, mResume}) {
		t.Errorf("the printer got %v", methods)
	}

	// The printer got the start, and the connection to it is gone before it answers.
	r.printer.set(func() { r.printer.methods = nil; r.printer.silent[mStart] = true })
	sent := func(what string, want ...int) {
		t.Helper()
		eventually(t, what, func() bool { m, _ := r.printer.written(); return slices.Equal(m, want) })
	}
	was := l.gen()
	l.command("lost", "start", start, nil)
	sent("the start", mStart)
	r.printer.kick()
	if got := l.outcome("lost"); got != "UNKNOWN" {
		t.Errorf("a start without an answer: %s", got)
	}
	eventually(t, "another connection to the printer", func() bool {
		return at(l.last("link_update"), "link", "phase") == "LINK_PHASE_UP" && l.gen() != was
	})

	// Replicator is gone before the printer answers: nobody is told, and nothing is sent
	// again. What had not left never does, not even in the next session.
	l.command("cut", "start", start, nil)
	sent("the next start", mStart, mStart)
	hold := make(chan struct{})
	defer close(hold)
	store.mu.Lock()
	store.hold = hold
	store.mu.Unlock()
	l.command("file", "upload", verbs(store.URL + "/file")["upload"], nil)
	l.command("behind", "cancel", object{}, nil)
	eventually(t, "the download", func() bool { return len(store.asked()) == 1 })
	l.ws.Close()
	l = r.link(2)
	l.command("old", "cancel", object{}, object{"ws_session_id": "bws_1"})
	if got := l.outcome("old"); got != "NOT_SENT GENERATION_MISMATCH" {
		t.Errorf("for the earlier session: %s", got)
	}
	for _, id := range []string{"cut", "file", "behind"} {
		if l.reply(id) != nil {
			t.Errorf("%s was answered in another session", id)
		}
	}
	if methods, uploaded := r.printer.written(); !slices.Equal(methods, []int{mStart, mStart}) || uploaded != "" {
		t.Errorf("the printer got %v and %q", methods, uploaded)
	}
}

// The emergency stop waits neither for a download nor for what came before it, which then
// never runs.
func TestEmergencyStopOvertakes(t *testing.T) {
	r := newRig(t)
	store := newStorage(t)
	store.hold = make(chan struct{})
	defer close(store.hold)
	l := r.share(true, store.address())
	l.command("file", "upload", verbs(store.URL + "/file")["upload"], nil)
	l.command("start", "start", verbs("")["start"], nil)
	eventually(t, "the download", func() bool { return len(store.asked()) == 1 })
	l.command("stale", "emergency_stop", object{}, object{"local_link_gen": "1"})
	if got := l.outcome("stale"); got != "NOT_SENT GENERATION_MISMATCH" {
		t.Errorf("a stop for another connection: %s", got)
	}
	if l.reply("start") != nil || l.reply("file") != nil {
		t.Error("it stopped something")
	}
	l.command("stop", "emergency_stop", object{}, nil)
	for id, want := range map[string]string{"stop": "ACCEPTED", "file": "NOT_SENT", "start": "NOT_SENT"} {
		if got := l.outcome(id); got != want {
			t.Errorf("%s: %s, want %s", id, got, want)
		}
	}
	if methods, _ := r.printer.written(); !slices.Equal(methods, []int{mEmergencyStop}) {
		t.Errorf("the printer got %v", methods)
	}
	l.command("again", "resume", object{}, nil)
	if got := l.outcome("again"); got != "ACCEPTED" {
		t.Errorf("afterwards: %s", got)
	}
}

// The printer is bridged for the user who is signed in, under an ID that says nothing, and
// nothing of the user's network leaves this computer.
func TestPrinterBridgeOwnerBindingAndNoSecretLeak(t *testing.T) {
	r := newRig(t)
	if !strings.HasPrefix(r.id, "prt_") || len(r.id) != 36 || strings.Contains(strings.ToUpper(r.id), testSerial) {
		t.Errorf("the ID is %q", r.id)
	}
	secrets := []string{"127.0.0.1", testSerial, testCode}
	r.printer.set(func() {
		r.printer.status["print_status"] = map[string]any{"filename": "/home/127.0.0.1/" + testSerial + ".gcode", "uuid": testSerial, "print_duration": 5}
		r.printer.status["machine_status"] = map[string]any{"status": 2, "sub_status": 0}
	})
	l := r.share(true)
	for verb, args := range verbs("http://127.0.0.1/file") {
		l.command(verb, verb, args, nil)
		l.outcome(verb)
	}
	r.printer.set(func() { r.printer.serial = "F01ANOTHERONE99" })
	r.printer.kick()
	r.state(PrinterChanged)
	r.mu.Lock()
	events := fmt.Sprintf("%+v", r.events)
	r.mu.Unlock()
	r.fort.mu.Lock()
	raw := r.fort.raw.String()
	r.fort.mu.Unlock()
	for _, s := range append(secrets, strings.ToLower(testSerial), "F01ANOTHERONE99") {
		for where, text := range map[string]string{"a frame": raw, "the log": r.log.String(), "the main page's status": events + fmt.Sprintf("%+v", r.Status())} {
			if strings.Contains(text, s) {
				t.Errorf("%s has %q", where, s)
			}
		}
	}
	// The access code is in the keychain only.
	data, err := os.ReadFile(filepath.Join(r.dir, printersFile))
	if err != nil || strings.Contains(string(data), testCode) || r.secrets.m[secretKey(r.id)] != testCode {
		t.Errorf("the file: %v\n%s", err, data)
	}
	if info, err := os.Stat(filepath.Join(r.dir, printersFile)); runtime.GOOS != "windows" && (err != nil || info.Mode().Perm() != 0o600) {
		t.Errorf("the file's mode: %v %v", info.Mode(), err)
	}

	// The printer is somebody else's in that fort.
	r.printer.set(func() { r.printer.serial = testSerial })
	r.must(r.Unshare(r.id))
	r.fort.mu.Lock()
	r.fort.refuse = 1008
	r.fort.mu.Unlock()
	r.must(r.Share(r.id, testFort))
	r.state(NotAllowed)
	r.must(r.Unshare(r.id))

	// A signed-out user's printers are nobody's: the connection ends, and none is made.
	r.fort.mu.Lock()
	r.fort.refuse = 0
	r.fort.mu.Unlock()
	r.must(r.Share(r.id, testFort))
	l = r.link(2)
	r.fort.mu.Lock()
	r.fort.signedOut = true
	r.fort.mu.Unlock()
	<-l.gone
	r.state(SignedOut)
	r.fort.mu.Lock()
	dials := r.fort.dials
	r.fort.mu.Unlock()
	time.Sleep(60 * time.Millisecond)
	r.fort.mu.Lock()
	defer r.fort.mu.Unlock()
	if r.fort.dials != dials {
		t.Error("connected without a user")
	}
}

func TestFortWithoutTheService(t *testing.T) {
	r := newRig(t)
	r.fort.noService = true
	r.must(r.Share(r.id, testFort))
	r.state(NoService)
	r.fort.mu.Lock()
	dials := r.fort.dials
	r.fort.noService = false
	r.fort.mu.Unlock()
	if dials != 0 {
		t.Error("connected to a service that isn't there")
	}
	r.state(Connected)
}

// Turning sharing off ends both connections before it returns.
func TestUnshareCutsBothConnections(t *testing.T) {
	r := newRig(t)
	l := r.share(true)
	connected := func() (n int) {
		for _, c := range r.printer.mqtt.Clients.GetAll() {
			if !c.Net.Inline && !c.Closed() {
				n++
			}
		}
		return n
	}
	if connected() != 1 {
		t.Fatalf("%d connections to the printer", connected())
	}
	r.must(r.Unshare(r.id))
	if s := r.Status().Printers[0]; s.Shared || s.AllowControl || s.State != Off || s.Fort != "" {
		t.Errorf("afterwards: %+v", s)
	}
	select {
	case <-l.gone:
	case <-time.After(time.Second):
		t.Fatal("the connection to the fort is still there")
	}
	if l.mu.Lock(); l.code != 1000 {
		t.Errorf("closed with %d", l.code)
	}
	l.mu.Unlock()
	eventually(t, "the printer's connection to end", func() bool { return connected() == 0 })
}

// A connection that replaced this one keeps the printer: the two would take turns else.
func TestReplacedStaysAway(t *testing.T) {
	r := newRig(t)
	r.fort.refuse = closeReplaced
	r.must(r.Share(r.id, testFort))
	r.state(Replaced)
	time.Sleep(100 * time.Millisecond)
	r.fort.mu.Lock()
	if r.fort.dials != 1 {
		t.Errorf("connected %d times", r.fort.dials)
	}
	r.fort.refuse = 0
	r.fort.mu.Unlock()
	r.must(r.Unshare(r.id))
	r.must(r.Share(r.id, testFort))
	r.state(Connected)
}

// The fort's interface can ask for a printer's window only while this computer connects the
// printer to that fort, for a user who is signed in. What is wrong with the printer, which
// its state says first, doesn't hide that it is another computer's or somebody else's.
func TestAskForIsForTheFortsOwnPrinter(t *testing.T) {
	for name, refuse := range map[string]struct {
		code  int
		state State
	}{"replaced": {closeReplaced, Replaced}, "somebody else's": {closeForbidden, NotAllowed}} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t)
			ask := func(id, fort string, ok bool) {
				t.Helper()
				if got, err := r.AskFor(t.Context(), id, fort); ok != (err == nil) || ok && got.ID != id {
					t.Errorf("%s in %s: %+v, %v", id, fort, got, err)
				}
			}
			ask(r.id, testFort, false) // not shared
			r.share(false)
			ask(r.id, testFort, true)
			ask(r.id, "other", false)
			ask(r.id, "", false)
			ask("prt_0", testFort, false)

			// Signed out, before the connection knows.
			r.fort.mu.Lock()
			r.fort.signedOut = true
			r.fort.mu.Unlock()
			ask(r.id, testFort, false)
			r.fort.mu.Lock()
			r.fort.signedOut = false
			r.fort.mu.Unlock()

			r.must(r.Unshare(r.id))
			r.fort.mu.Lock()
			r.fort.refuse = refuse.code
			r.fort.mu.Unlock()
			r.must(r.Share(r.id, testFort))
			r.state(refuse.state)
			ask(r.id, testFort, false)
			r.printerUp() // a kick while it connects costs the driver seconds
			r.printer.set(func() { r.printer.code = "K7M2QX9P" })
			r.printer.kick()
			r.state(PrinterCode)
			if r.Status().Printers[0].Bridged {
				t.Error("the page is told that it is this computer's")
			}
			ask(r.id, testFort, false)
		})
	}
}

// Replicator hears of changes, and not again and again that there is none.
func TestTelemetryOnlyWithNews(t *testing.T) {
	r := newRig(t)
	l := r.share(false)
	count := func() (n int) {
		for _, f := range l.all() {
			if f["telemetry"] != nil {
				n++
			}
		}
		return n
	}
	n := count()
	time.Sleep(500 * time.Millisecond) // the driver asks the printer about 5 times
	if got := count(); got != n {
		t.Errorf("%d reports without news", got-n)
	}
	r.printer.set(func() { r.printer.status["heater_bed"] = map[string]any{"temperature": 60.0, "target": 60} })
	eventually(t, "the temperature", func() bool { return at(l.last("telemetry"), "telemetry", "bed_temp", "current_c") == 60.0 })
	r.printer.set(func() { r.printer.status["machine_status"] = map[string]any{"status": 2, "sub_status": 0} })
	eventually(t, "the state", func() bool { return at(l.last("telemetry"), "telemetry", "state") != "PRINTER_STATE_IDLE" })
}

func TestPrintersOutliveARestart(t *testing.T) {
	r := newRig(t)
	r.share(true, "storage.local:9000")
	again := New(r.options())
	s := again.Status().Printers
	if len(s) != 1 || s[0].ID != r.id || !s[0].Shared || !s[0].AllowControl || s[0].Fort != testFort {
		t.Errorf("after a restart: %+v", s)
	}
	if ask, err := again.Ask(r.id); err != nil || !slices.Equal(ask.Storage, []string{"storage.local:9000"}) {
		t.Errorf("asked: %+v, %v", ask, err)
	}

	// Adding the same printer again keeps what it is to the fort.
	r.must(r.Add(t.Context(), "127.0.0.1", "Attic", testCode))
	if s := r.Status().Printers; len(s) != 1 || s[0].ID != r.id || s[0].Name != "Attic" {
		t.Errorf("added again: %+v", s)
	}
	// Its fort was removed.
	r.UnshareWhere(func(fort string) bool { return fort == "other" })
	if !r.Status().Printers[0].Shared {
		t.Error("unshared for another fort")
	}
	r.UnshareWhere(func(fort string) bool { return fort == testFort })
	if s := r.Status().Printers[0]; s.Shared || s.AllowControl {
		t.Errorf("its fort was removed: %+v", s)
	}
	r.must(r.Remove(r.id))
	if len(r.Status().Printers) != 0 || len(r.secrets.m) != 0 {
		t.Error("something is left of it")
	}

	// A file that can't be read shares nothing, and is not replaced.
	path := filepath.Join(r.dir, printersFile)
	r.must(os.WriteFile(path, []byte(`{"version":9}`), 0o600))
	broken := New(r.options())
	if err := broken.Add(t.Context(), "127.0.0.1", "Workshop", testCode); err == nil {
		t.Error("added to a file of another version")
	}
	if data, _ := os.ReadFile(path); string(data) != `{"version":9}` {
		t.Errorf("the file was replaced: %s", data)
	}
}

func TestAddRefuses(t *testing.T) {
	r := newRig(t)
	for _, name := range []string{"", "  ", "a\nb", strings.Repeat("x", 65), "at 192.168.1.5", "AA:BB:CC:DD:EE:FF", "CC2 " + testSerial, strings.ToLower(testSerial), "code " + testCode, "fe80::1"} {
		if err := r.Add(t.Context(), "127.0.0.1", name, testCode); !errors.Is(err, ErrName) {
			t.Errorf("%q: %v", name, err)
		}
	}
	if err := r.Add(t.Context(), "127.0.0.1", "Workshop", ""); !errors.Is(err, ErrAccessCode) {
		t.Errorf("without an access code: %v", err)
	}
	r.printer.set(func() { r.printer.serial = "" })
	if err := r.Add(t.Context(), "127.0.0.1", "Workshop", testCode); !errors.Is(err, ErrNotFound) {
		t.Errorf("added what doesn't answer: %v", err)
	}
	r.printer.set(func() {
		if r.printer.logins != 0 {
			t.Error("the access code was sent")
		}
	})
}

func TestStorageAddresses(t *testing.T) {
	for typed, want := range map[string]string{
		"": "", " NAS.local:9000 ": "nas.local:9000", "nas.local": "nas.local:443 nas.local:80", "http://nas.local/files": "nas.local:80",
		"https://nas.local": "nas.local:443", "192.168.1.9:9000": "192.168.1.9:9000", "[fd00::1]:9000": "[fd00::1]:9000",
		"ftp://nas.local": "!", "nas.local:0": "!", "nas.local:99999": "!", "me@nas.local": "!", "*": "!", "*.local:80": "!", ":9000": "!", "a b": "!",
	} {
		got, err := storageAddresses([]string{typed})
		if s := strings.Join(got, " "); s != want && (want != "!" || !errors.Is(err, ErrStorage)) {
			t.Errorf("%q: %q, %v; want %q", typed, s, err, want)
		}
	}
}

// code is the access code in the keychain.
func (r *rig) code() string {
	v, _, _ := r.secrets.Get(secretKey(r.id))
	return v
}

func TestUpdateCode(t *testing.T) {
	r := newRig(t)
	r.share(true)
	const next = "K7M2QX9P"
	update := func(want error) {
		t.Helper()
		if err := r.UpdateCode(t.Context(), r.id, next); !errors.Is(err, want) {
			t.Errorf("got %v, want %v", err, want)
		}
	}
	kept := func() {
		t.Helper()
		if r.code() != testCode {
			t.Errorf("the code is %q now", r.code())
		}
	}
	if err := r.UpdateCode(t.Context(), r.id, ""); !errors.Is(err, ErrAccessCode) {
		t.Errorf("without a code: %v", err)
	}
	update(ErrCodeRefused)
	kept()
	r.state(Connected) // with the old one

	// Another device gets neither code, and is never trusted here.
	r.printer.set(func() { r.printer.serial, r.printer.logins = "F01ANOTHERONE99", 0 })
	update(ErrOther)
	kept()
	r.printer.set(func() {
		if r.printer.logins != 0 {
			t.Error("another device got an access code")
		}
		r.printer.serial = ""
	})
	update(ErrUnreachable)
	kept()

	r.printer.set(func() { r.printer.serial, r.printer.code = testSerial, next })
	r.printer.kick()
	r.state(PrinterCode)
	update(nil)
	r.state(Connected)
	if s := r.Status().Printers[0]; r.code() != next || !s.Shared || !s.AllowControl || s.Model != "Elegoo Centauri Carbon 2" {
		t.Errorf("afterwards: %q, %+v", r.code(), s)
	}

	// Saved for a printer that is off.
	r.printer.set(func() { r.printer.serial = "" })
	r.must(r.SaveCode(r.id, testCode))
	if r.code() != testCode {
		t.Error("not saved")
	}
	r.printer.set(func() { r.printer.serial, r.printer.code = testSerial, testCode })
	r.state(Connected)
	if s := r.log.String(); strings.Contains(s, next) || strings.Contains(s, testCode) {
		t.Error("the log has an access code")
	}
}

// The end of sharing and a window that closes end a trial, and nothing of it is saved.
func TestUpdateCodeStops(t *testing.T) {
	r := newRig(t)
	r.share(false)
	r.printer.set(func() { r.printer.serial = "" }) // the trial waits for an answer
	trying := func(ctx context.Context) chan error {
		out := make(chan error, 1)
		go func() { out <- r.UpdateCode(ctx, r.id, "K7M2QX9P") }()
		eventually(t, "the trial", func() bool { r.Bridge.mu.Lock(); defer r.Bridge.mu.Unlock(); return r.trials[r.id] != nil })
		return out
	}
	done := trying(t.Context())
	r.must(r.Unshare(r.id))
	if err := <-done; !errors.Is(err, ErrStopped) {
		t.Errorf("unshared: %v", err)
	}
	if s := r.Status().Printers[0]; s.Shared || s.State != Off || r.code() != testCode {
		t.Errorf("unshared: %+v", s)
	}
	ctx, cancel := context.WithCancel(t.Context())
	done = trying(ctx)
	cancel()
	if err := <-done; err == nil || r.code() != testCode {
		t.Errorf("closed: %v", err)
	}
	done = trying(t.Context())
	r.must(r.Remove(r.id))
	if err := <-done; err == nil || len(r.secrets.m) != 0 || len(r.Status().Printers) != 0 {
		t.Errorf("removed: %v", err)
	}
}

// Only ConnectAgain trusts another device, and only once it took the code.
func TestConnectAgain(t *testing.T) {
	const other, next = "F01ANOTHERONE99", "K7M2QX9P"
	r := newRig(t)
	r.share(true)
	pinned := func() string { p, _ := r.find(r.id); return p.Serial }
	r.printer.set(func() { r.printer.serial, r.printer.code = other, next })
	r.printer.kick()
	r.state(PrinterChanged)
	if ask, err := r.Ask(r.id); err != nil || ask.State != PrinterChanged || ask.Driver != "elegoo_cc2" || ask.Model != "Elegoo Centauri Carbon 2" {
		t.Errorf("asked: %+v, %v", ask, err)
	}
	if err := r.ConnectAgain(t.Context(), r.id, "wrongcode"); !errors.Is(err, ErrCodeRefused) {
		t.Errorf("a wrong code: %v", err)
	}
	if pinned() != testSerial || r.code() != testCode {
		t.Error("the old trust is gone before the new connection worked")
	}
	r.state(PrinterChanged)

	// A device that is paired as another printer doesn't become this one, too.
	r.must(r.Add(t.Context(), "127.0.0.1", "Attic", next))
	if err := r.ConnectAgain(t.Context(), r.id, next); !errors.Is(err, ErrOther) {
		t.Errorf("paired as another one: %v", err)
	}
	r.must(r.Remove(r.Status().Printers[1].ID))

	r.must(r.ConnectAgain(t.Context(), r.id, next))
	r.state(Connected)
	if s := r.Status().Printers; len(s) != 1 || s[0].ID != r.id || pinned() != other || r.code() != next {
		t.Errorf("afterwards: %+v", s)
	}
	r.fort.mu.Lock()
	defer r.fort.mu.Unlock()
	for _, secret := range []string{other, testSerial, next, testCode, "127.0.0.1"} {
		if strings.Contains(r.fort.raw.String(), secret) {
			t.Errorf("the fort got %q", secret)
		}
	}
	if s := r.log.String(); strings.Contains(s, next) || strings.Contains(s, "wrongcode") {
		t.Error("the log has an access code")
	}
}
