// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"bytes"
	"context"
	"encoding/json"
	"image"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

// guestDir is deleted by TestMain.
var guestDir string

// guest is the scope-browser program.
var guest = sync.OnceValues(func() (string, error) {
	dir, err := os.MkdirTemp("", "scope-browser")
	if err != nil {
		return "", err
	}
	guestDir = dir
	program := filepath.Join(dir, "scope-browser")
	out, err := exec.Command("go", "build", "-o", program, "../../cmd/scope-browser").CombinedOutput()
	if err != nil {
		os.Stderr.Write(out)
	}
	return program, err
})

// listen serves every connection, as the tunnel to a VM does.
func listen(t *testing.T, s *Session) (address string) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(func() { l.Close(); cancel(); wg.Wait() })
	wg.Go(func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			wg.Go(func() { _ = s.Serve(ctx, conn) })
		}
	})
	return l.Addr().String()
}

type cliOutput struct {
	OK           bool
	Effects      string
	TargetOrigin string `json:"target_origin"`
	Capabilities []string
	Generation   uint64 `json:"session_generation"`
	Snapshot     struct {
		Nodes []struct {
			Name string
			Ref  string `json:"element_ref"`
		}
	}
	Screenshot   struct{ Width, Height, Bytes int }
	CancelResult struct{ Outcome string } `json:"cancel_result"`
	Files        []struct {
		ID   string `json:"file_id"`
		Path string `json:"relative_path"`
		Size int64  `json:"size_bytes"`
	}
	Error struct {
		Code        string
		NotExecuted bool `json:"not_executed"`
	}
}

// cli runs the program for real. Its address comes from the environment.
type cli struct {
	t       *testing.T
	address string
}

func (c cli) command(args ...string) (*exec.Cmd, *bytes.Buffer) {
	c.t.Helper()
	program, err := guest()
	if err != nil {
		c.t.Fatal(err)
	}
	cmd := exec.Command(program, args...)
	cmd.Env = append(os.Environ(), "NEXUS_DEVICE_BROWSER="+c.address)
	var stdout bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, os.Stderr
	return cmd, &stdout
}

// run wants an exit without an error for "", else that error.
func (c cli) run(want string, args ...string) (out cliOutput) {
	c.t.Helper()
	cmd, stdout := c.command(args...)
	err := cmd.Run()
	if e := json.Unmarshal(stdout.Bytes(), &out); e != nil {
		c.t.Fatalf("%v: %v, output %q", args, e, stdout)
	}
	if out.Error.Code != want || out.OK != (want == "") || (err == nil) != out.OK {
		c.t.Fatalf("%v: %v, output %s, want %q", args, err, stdout, want)
	}
	return out
}

func (c cli) ref(name string) string {
	c.t.Helper()
	out := c.run("", "snapshot")
	for _, n := range out.Snapshot.Nodes {
		if n.Name == name && n.Ref != "" {
			return n.Ref
		}
	}
	c.t.Fatalf("there is no %q in %+v", name, out)
	return ""
}

func proveCLI(b bench) {
	m := b.manager()
	grant := b.grant(m, Policy{})
	s, err := m.Attach(b.t.Context(), grant, "")
	if err != nil {
		b.t.Fatal(err)
	}
	c := cli{b.t, listen(b.t, s)}
	path, _ := gerber(b)
	file := b.register(m, grant, path, b.portal.vendor.URL)
	picture := filepath.Join(b.t.TempDir(), "shot.png")

	first := c.run("", "capabilities")
	if len(first.Capabilities) != 9 || first.TargetOrigin != b.portal.vendor.URL {
		b.t.Errorf("got %+v", first)
	}
	// The page has a payment frame that isn't approved.
	if out := c.run("ORIGIN_APPROVAL_REQUIRED", "screenshot", "--output", picture); !out.Error.NotExecuted || out.Effects != "none" {
		b.t.Errorf("got %+v", out)
	}
	if _, err := os.Stat(picture); err == nil {
		b.t.Error("a refused screenshot left a file")
	}

	c.run("", "select", "--ref", c.ref("Layers"), "--value", "4")
	// Each command is a stream of its own, and a ref is good for all of them.
	quantity := c.ref("Quantity")
	c.run("", "type", "--ref", quantity, "--text", "1")
	c.run("", "type", "--ref", quantity, "--text", "0") // after what is there
	c.run("", "scroll", "--dy", "10")
	c.run("USAGE", "upload", "--ref", c.ref("Gerber"), "--file-id", path)
	c.run("FILE_NOT_APPROVED", "upload", "--ref", c.ref("Gerber"), "--file-id", "bfile_unknown")
	c.run("", "upload", "--ref", c.ref("Gerber"), "--file-id", file)
	c.run("", "click", "--ref", c.ref("Add to cart"))
	c.run("", "wait", "--timeout", "10s", "--text", "layers 4, quantity 10")
	if n := b.portal.orders.Load(); n != 1 {
		b.t.Errorf("%d carts", n)
	}

	if out := c.run("ORIGIN_APPROVAL_REQUIRED", "click", "--ref", c.ref("Pay")); out.Effects != "unknown" {
		b.t.Errorf("got %+v", out)
	}
	held, _ := s.Blocked()
	if err := s.Approve(b.t.Context(), held.ID); err != nil {
		b.t.Fatal(err)
	}
	c.run("", "wait", "--timeout", "10s", "--text", "payment page /checkout")
	if out := c.run("INVALID_REQUEST", "click", "--ref", quantity); !out.Error.NotExecuted { // of the page before
		b.t.Errorf("got %+v", out)
	}
	for _, args := range [][]string{nil, {"--max-width", "200", "--max-height", "100"}} {
		out := c.run("", append([]string{"screenshot", "--output", picture}, args...)...)
		f, err := os.Open(picture)
		if err != nil {
			b.t.Fatal(err)
		}
		shot, _, err := image.Decode(f)
		f.Close()
		if err != nil {
			b.t.Fatal(err)
		}
		if d := shot.Bounds(); d.Dx() != out.Screenshot.Width || d.Dy() != out.Screenshot.Height || args != nil && (d.Dx() > 200 || d.Dy() > 100) {
			b.t.Errorf("%v: %v, %+v", args, d, out)
		}
	}
	last := c.run("", "navigate", "--url", b.portal.vendor.URL+"/")
	if last.Generation <= first.Generation || last.TargetOrigin != b.portal.vendor.URL {
		b.t.Errorf("got %+v after %+v", last, first)
	}
	c.run("ORIGIN_APPROVAL_REQUIRED", "navigate", "--url", b.portal.other.URL)

	// SIGINT cancels.
	cmd, stdout := c.command("wait", "--duration", "10m", "--request-id", "long")
	if err := cmd.Start(); err != nil {
		b.t.Fatal(err)
	}
	running(b.t, s, "long")
	if err := cmd.Process.Signal(os.Interrupt); err != nil {
		b.t.Fatal(err)
	}
	_ = cmd.Wait()
	var out cliOutput
	if err := json.Unmarshal(stdout.Bytes(), &out); err != nil || out.Error.Code != "CANCELLED" || out.CancelResult.Outcome != "CANCELLED_IN_FLIGHT" {
		b.t.Errorf("%v: %s", err, stdout)
	}
	if got := c.run("", "cancel", "--target", "long").CancelResult.Outcome; got != "NOT_FOUND" {
		b.t.Error("the cancel of an earlier session is", got)
	}

	// One that ends while it runs is not sent again.
	cmd, stdout = c.command("wait", "--duration", "10m", "--request-id", "cut")
	if err := cmd.Start(); err != nil {
		b.t.Fatal(err)
	}
	running(b.t, s, "cut")
	s.mu.Lock()
	generation := s.stream.generation
	s.stream.cancel()
	s.mu.Unlock()
	_ = cmd.Wait()
	out = cliOutput{}
	if err := json.Unmarshal(stdout.Bytes(), &out); err != nil || cmd.ProcessState.ExitCode() != 3 || out.Error.Code != "CONNECTION_LOST" || out.Effects != "unknown" {
		b.t.Errorf("%v: %s", err, stdout)
	}
	if next := c.run("", "capabilities").Generation; next != generation+1 {
		b.t.Errorf("somebody connected in between: %d after %d", next, generation)
	}
}

// TestQueueOverTCP is what one run of the program can't do: several requests on
// one connection, with the client that the program uses.
func TestQueueOverTCP(t *testing.T) {
	b := bench{t, newPortal(t), GrantFile{filepath.Join(t.TempDir(), "grants.json")}, browsers["mock"]}
	m := b.manager()
	s, err := m.Attach(t.Context(), b.grant(m, Policy{}), "")
	if err != nil {
		t.Fatal(err)
	}
	s.maxQueue, s.maxLedger = 1, 8
	u := &user{client: connect(t, s)}
	add := u.ref("Add to cart") // 1 ID
	u.ask("flying", waitFor(60_000))
	running(t, s, "flying")
	u.ask("waiting", click(add))
	if e := u.run("over", click(add), CodeQueueFull).GetError(); !e.GetNotExecuted() {
		t.Error("the refused action may have done something")
	}
	id := u.cancel("waiting")
	if e := u.result("waiting", CodeCancelled).GetError(); !e.GetNotExecuted() {
		t.Error("the waiting action may have done something")
	}
	u.outcome(id, CancelledBeforeExecution)
	u.ask("room", waitText("visitor new"))
	id = u.cancel("flying")
	u.result("flying", CodeCancelled)
	// The answer to the cancel and that of the next action come in this order.
	u.outcome(id, CancelledInFlight)
	u.result("room", 0)
	// 7 IDs so far.
	u.run("last", waitText("visitor new"), 0)
	u.run("exhausted", click(add), CodeQueueFull)
	u.eof()
	u = &user{client: connect(t, s)}
	u.run("exhausted", waitText("visitor new"), 0)
	if n := b.portal.orders.Load(); n != 0 {
		t.Errorf("%d orders", n)
	}
}

func TestCLIUsage(t *testing.T) {
	c := cli{t, "127.0.0.1:1"}
	for _, args := range []string{
		"", "nonsense", "click", "click --ref e1 more", "type --ref e1", "type --ref e1 --text a --text-stdin", "wait", "wait --text a --duration 1s",
		"screenshot", "screenshot --output x --format gif", "screenshot --output x --max-width 9000", "upload --ref e1 --file-id /etc/passwd",
		"upload --ref e1", "upload --ref e1 --file-id a --file-id ../b", "files more",
		"--endpoint localhost:1 snapshot", "--endpoint tcp://127.0.0.1:1 snapshot", "snapshot --timeout -1s", "scroll --dy 3000000000",
	} {
		c.run("USAGE", strings.Fields(args)...)
	}
	if out := c.run("NOT_CONNECTED", "snapshot"); out.Effects != "none" {
		t.Errorf("got %+v", out)
	}
	c.address = ""
	t.Setenv("NEXUS_REMOTE_DEVICES_FILE", filepath.Join(t.TempDir(), "missing.json"))
	c.run("NOT_CONNECTED", "snapshot")
}
