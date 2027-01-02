// SPDX-License-Identifier: Apache-2.0

//go:build desktop && linux

package main

import (
	"bytes"
	"debug/elf"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/nativemessaging"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/endpointsv1"
)

// packageEnv is the scope-browser archive of a release; .mise/tasks/test-go-browser-package sets it.
const packageEnv = "SCOPE_BROWSER_PACKAGE"

// guest is an agent's machine: the released client, and what Nexus gives it.
type guest struct {
	f       *fort
	x       *chrome
	program string
	// env is the client's whole environment.
	env []string
	// devices is Nexus's list of what is lent to the machine.
	devices  string
	revision uint64
}

func newGuest(t *testing.T, f *fort, x *chrome, archive string) *guest {
	t.Helper()
	dir := t.TempDir()
	if out, err := exec.Command("tar", "-C", dir, "-xJf", archive).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	program := filepath.Join(dir, strings.TrimSuffix(filepath.Base(archive), ".tar.xz"), "scope-browser")
	// It has to start on any Linux, also one without this machine's libraries.
	e, err := elf.Open(program)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	for _, p := range e.Progs {
		if p.Type == elf.PT_INTERP {
			t.Error("the program isn't static")
		}
	}
	return &guest{f: f, x: x, program: program, devices: filepath.Join(t.TempDir(), "endpoints.json")}
}

// gateway is an address of a lease on the agent's side.
func gateway(t *testing.T) *net.TCPListener {
	t.Helper()
	l, err := net.ListenTCP("tcp", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	return l
}

func lentAt(lease string, l *net.TCPListener) *endpointsv1.Endpoint {
	return &endpointsv1.Endpoint{LeaseId: lease, Kind: "browser", Endpoint: l.Addr().String(), UntilRevoked: true}
}

// list replaces the list as Nexus does: a new file takes the place of the old one.
func (g *guest) list(lent ...*endpointsv1.Endpoint) {
	t := g.f.t
	t.Helper()
	g.revision++
	b, err := endpointsv1.Write(&endpointsv1.Snapshot{VmInstanceId: "run-1", Revision: g.revision, Endpoints: lent})
	if err != nil {
		t.Fatal(err)
	}
	if err := errors.Join(os.WriteFile(g.devices+".new", b, 0o600), os.Rename(g.devices+".new", g.devices)); err != nil {
		t.Fatal(err)
	}
}

type clientRun struct {
	exit     int
	stdout   string
	OK       bool
	Error    struct{ Code string }
	Browsers []struct {
		Lease    string `json:"lease_id"`
		Endpoint string
	}

	Snapshot *struct {
		Title string
		Nodes []struct{ Name string }
	}
}

// start runs "scope-browser snapshot".
func (g *guest) start(options ...string) <-chan clientRun {
	t := g.f.t
	t.Helper()
	cmd := exec.Command(g.program, append(options, "snapshot", "--timeout", "10s")...)
	cmd.Env = g.env
	var stdout bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, os.Stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cmd.Process.Kill() })
	done := make(chan clientRun, 1)
	go func() {
		cmd.Wait()
		r := clientRun{exit: cmd.ProcessState.ExitCode(), stdout: stdout.String()}
		if err := json.Unmarshal(stdout.Bytes(), &r); err != nil {
			t.Errorf("%v: %q", err, r.stdout)
		}
		done <- r
	}()
	return done
}

// connect makes the client's connection to l a stream with this lease.
func (g *guest) connect(l *net.TCPListener, lease int) {
	g.f.t.Helper()
	l.SetDeadline(time.Now().Add(10 * time.Second))
	conn, err := l.Accept()
	if err != nil {
		g.f.t.Fatal("the client did not connect:", err)
	}
	go g.f.tunnel(conn, g.f.openAs("browser", lease))
}

// untouched is for after the client's end: nothing connected to l.
func (g *guest) untouched(l *net.TCPListener) {
	g.f.t.Helper()
	l.SetDeadline(time.Now().Add(50 * time.Millisecond))
	if conn, err := l.Accept(); err == nil {
		conn.Close()
		g.f.t.Error("the client connected to", l.Addr())
	} else if !errors.Is(err, os.ErrDeadlineExceeded) {
		g.f.t.Error(err)
	}
}

// refused wants a client without a browser, and that nothing got to the user's.
func (g *guest) refused(when string, run <-chan clientRun) {
	t := g.f.t
	t.Helper()
	if r := within(t, run, "end of the client"); r.exit != 3 || r.OK || r.Error.Code != "NOT_CONNECTED" || r.Snapshot != nil {
		t.Errorf("%s: exit code %d, %s", when, r.exit, r.stdout)
	}
	g.x.quiet()
}

// reads wants the page with this text from the tab of the share, through l.
func (g *guest) reads(share, text string, l *net.TCPListener, options ...string) {
	t, x := g.f.t, g.x
	t.Helper()
	got := g.start(options...)
	g.connect(l, g.f.leases)
	start := hears[*nativemessaging.SessionStart](x)
	if start.ShareID != share {
		t.Fatalf("a session with %q, not %q", start.ShareID, share)
	}
	x.say(&nativemessaging.SessionReady{ShareID: share, SessionGeneration: start.SessionGeneration, TargetOrigin: shop})
	r := hears[*nativemessaging.Request](x)
	if r.GetSnapshot() == nil {
		t.Fatalf("%v", r)
	}
	x.answer(r.BrowserRequest, &wire.BrowserResponse{Result: &browserv1.BrowserBridgeResponse_Snapshot{Snapshot: &browserv1.BrowserSnapshot{
		TargetOrigin: shop, Title: "Fixture", Nodes: []*browserv1.BrowserSnapshotNode{{Role: "heading", Name: text}},
	}}})
	if r := within(t, got, "end of the client"); r.exit != 0 || !r.OK || r.Snapshot == nil || r.Snapshot.Title != "Fixture" || len(r.Snapshot.Nodes) != 1 || r.Snapshot.Nodes[0].Name != text {
		t.Fatalf("exit code %d, %s", r.exit, r.stdout)
	}
	hears[*nativemessaging.SessionEnd](x)
}

// tunnel is what Nexus does between an agent's connection and its stream.
func (f *fort) tunnel(conn net.Conn, s *agentConn) {
	defer conn.Close()
	defer s.Close()
	if why := <-s.opened; why != "" {
		return
	}
	go func() {
		io.Copy(s, conn)
		f.write.Lock()
		defer f.write.Unlock()
		f.ws.WriteMessage(websocket.TextMessage, fmt.Appendf(nil, `{"type":"stream_close","stream_id":%d,"reason":"eof"}`, s.id))
	}()
	io.Copy(conn, s)
}

// stopSharing is the user's "Stop sharing" in the app.
func (g *guest) stopSharing(b *browsers, id, share string) {
	t := g.f.t
	t.Helper()
	if err := b.tabs.Stop(id); err != nil {
		t.Fatal(err)
	}
	hears[*nativemessaging.ShareEnd](g.x)
	g.x.say(&nativemessaging.ShareEnded{ShareID: share, Reason: nativemessaging.HostEnded})
	g.f.device(false)
}

// TestBrowserClientFromPackagedRuntime is a loan as an agent sees it, with the client that
// a release ships. The extension's side and Nexus are played by the test; the host that
// Chrome starts, the app's bridge and its leases are real.
func TestBrowserClientFromPackagedRuntime(t *testing.T) {
	archive := os.Getenv(packageEnv)
	if archive == "" {
		t.Skip(packageEnv + " is not set; run .mise/tasks/test-go-browser-package")
	}

	// The agent's machine runs already, with the address, when the user lends the tab.
	t.Run("the address in the environment", func(t *testing.T) {
		b := runningApp(t)
		x := share(t, b)
		f := newFort(t, b)
		id := f.device(true)
		g := newGuest(t, f, x, archive)
		l := gateway(t)
		g.env = []string{"NEXUS_DEVICE_BROWSER=" + l.Addr().String()}
		refused := func(when string, lease int) {
			t.Helper()
			run := g.start()
			g.connect(l, lease)
			g.refused(when, run)
		}

		refused("before the loan", 1)
		f.lend()
		g.reads("s1", "the first loan", l)
		g.reads("s1", "the first loan, again", l)

		lent := f.leases
		f.revoke()
		refused("after the loan", lent)
		refused("without a loan", f.leases)

		f.lend()
		g.reads("s1", "the second loan", l)
		g.stopSharing(b, id, "s1")
		refused("after the user stopped sharing", f.leases)
	})

	// Only Nexus's list says what is lent; the machine's environment never changes.
	t.Run("the list of lent devices", func(t *testing.T) {
		b := runningApp(t)
		x := share(t, b)
		f := newFort(t, b)
		id := f.device(true)
		g := newGuest(t, f, x, archive)
		g.env = []string{"NEXUS_REMOTE_DEVICES_FILE=" + g.devices}
		phone := gateway(t)
		adb := lentAt("phone", phone)
		adb.Kind = "adb"

		g.refused("without a list", g.start())
		g.list()
		g.refused("with an empty list", g.start())
		g.list(adb)
		g.refused("with a phone only", g.start())

		old := gateway(t)
		f.lend()
		g.list(adb, lentAt("first", old))
		g.reads("s1", "lent after the start", old)

		// The old address still answers here, so only the client keeps away from it.
		f.revoke()
		g.list(adb)
		g.refused("after the loan", g.start())
		g.untouched(old)

		// The user shares again, and the new lease has a port of its own.
		g.stopSharing(b, id, "s1")
		x.say(&nativemessaging.Share{ShareID: "s2", TargetOrigin: shop})
		if again := f.device(true); again == id {
			t.Fatal("the new share is the same device")
		}
		f.lend()
		shared := gateway(t)
		g.list(adb, lentAt("second", shared))
		g.reads("s2", "shared again", shared)
		g.untouched(old)

		other := gateway(t)
		g.list(adb, lentAt("second", shared), lentAt("third", other))
		r := within(t, g.start(), "end of the client")
		if r.exit != 2 || r.OK || r.Error.Code != "USAGE" || r.Snapshot != nil || len(r.Browsers) != 2 ||
			r.Browsers[0].Lease != "second" || r.Browsers[0].Endpoint != shared.Addr().String() ||
			r.Browsers[1].Lease != "third" || r.Browsers[1].Endpoint != other.Addr().String() {
			t.Errorf("with two browsers: exit code %d, %s", r.exit, r.stdout)
		}
		x.quiet()
		g.untouched(shared)
		g.reads("s2", "the one that the agent chose", shared, "--endpoint", shared.Addr().String())
		for _, l := range []*net.TCPListener{old, shared, other, phone} {
			g.untouched(l)
		}
	})
}
