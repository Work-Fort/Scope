// SPDX-License-Identifier: Apache-2.0

//go:build desktop && linux

package main

import (
	"bytes"
	"debug/elf"
	"encoding/json"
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
)

// packageEnv is the scope-browser archive of a release; .mise/tasks/test-go-browser-package sets it.
const packageEnv = "SCOPE_BROWSER_PACKAGE"

// guest is an agent's machine: the released client, and the address that Nexus gives it.
type guest struct {
	f        *fort
	program  string
	endpoint *net.TCPListener
}

func newGuest(t *testing.T, f *fort, archive string) *guest {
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
	l, err := net.ListenTCP("tcp", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	return &guest{f, program, l}
}

type clientRun struct {
	exit   int
	stdout string
	OK     bool
	Error  struct{ Code string }

	Snapshot *struct {
		Title string
		Nodes []struct{ Name string }
	}
}

// read runs "scope-browser snapshot", whose connection becomes a stream with this lease.
func (g *guest) read(lease int) <-chan clientRun {
	t := g.f.t
	t.Helper()
	cmd := exec.Command(g.program, "snapshot", "--timeout", "10s")
	cmd.Env = []string{"NEXUS_DEVICE_BROWSER=" + g.endpoint.Addr().String()}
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
	g.endpoint.SetDeadline(time.Now().Add(10 * time.Second))
	conn, err := g.endpoint.Accept()
	if err != nil {
		t.Fatal("the client did not connect:", err)
	}
	go g.f.tunnel(conn, g.f.openAs("browser", lease))
	return done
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

// TestBrowserClientFromPackagedRuntime is a loan as an agent sees it, with the client that
// a release ships. The extension's side is played by the test; the host that Chrome starts,
// the app's bridge and its leases are real.
func TestBrowserClientFromPackagedRuntime(t *testing.T) {
	archive := os.Getenv(packageEnv)
	if archive == "" {
		t.Skip(packageEnv + " is not set; run .mise/tasks/test-go-browser-package")
	}
	b := runningApp(t)
	x := share(t)
	f := newFort(t, b)
	id := f.device(true)
	g := newGuest(t, f, archive)

	refused := func(when string, lease int) {
		t.Helper()
		if r := within(t, g.read(lease), "end of the client"); r.exit != 3 || r.OK || r.Error.Code != "NOT_CONNECTED" || r.Snapshot != nil {
			t.Errorf("%s: exit code %d, %s", when, r.exit, r.stdout)
		}
		x.quiet() // nothing got to the browser
	}
	reads := func(text string) {
		t.Helper()
		got := g.read(f.leases)
		start := hears[*nativemessaging.SessionStart](x)
		x.say(&nativemessaging.SessionReady{ShareID: "s1", SessionGeneration: start.SessionGeneration, TargetOrigin: shop})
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

	// The agent's machine runs already, with the address, when the user lends the tab.
	refused("before the loan", 1)
	f.lend()
	reads("the first loan")
	reads("the first loan, again")

	lent := f.leases
	f.revoke()
	refused("after the loan", lent)
	refused("without a loan", f.leases)

	f.lend()
	reads("the second loan")
	if err := b.tabs.Stop(id); err != nil {
		t.Fatal(err)
	}
	hears[*nativemessaging.ShareEnd](x)
	x.say(&nativemessaging.ShareEnded{ShareID: "s1", Reason: nativemessaging.HostEnded})
	f.device(false)
	refused("after the user stopped sharing", f.leases)
}
