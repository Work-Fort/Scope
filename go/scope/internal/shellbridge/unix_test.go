// SPDX-License-Identifier: Apache-2.0

//go:build linux || darwin

package shellbridge

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

// fakeIdentity has the rights of accounts. One that it doesn't know can do nothing.
type fakeIdentity struct {
	approval   map[uint32]Approval
	privileged map[uint32]bool
	broken     bool
}

func (f fakeIdentity) Approval(uid uint32) Approval {
	if a, ok := f.approval[uid]; ok {
		return a
	}
	return CannotApprove
}

func (f fakeIdentity) Privileged(uid uint32) (bool, error) {
	if f.broken {
		return false, errors.New("no answer")
	}
	return f.privileged[uid], nil
}

func local(t *testing.T) posixShell {
	return posixShell{home: t.TempDir(), env: func() []string { return append(os.Environ(), "SHELL_TEST=old") }}
}

// The tests run as one account, so the two ends take other ones for their own.
const (
	otherDesktop = 4_000_000_001
	otherHelper  = 4_000_000_002
)

// helperHere is a helper in this process, and the desktop's end of it.
func helperHere(t *testing.T, r Runner, id Identity) (unixPeer, *helperServer) {
	t.Helper()
	folder, err := os.MkdirTemp("", "sh") // t.TempDir is too long for a socket on macOS
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(folder) })
	here := uint32(os.Getuid())
	s := newHelperServer(helperConfig{Owners: []uint32{here}}, otherHelper, fakeIdentity{}, r)
	l, err := listenHelper(filepath.Join(folder, helperSocket))
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	over := make(chan error, 1)
	go func() { over <- s.serve(ctx, l) }()
	t.Cleanup(func() {
		cancel()
		if err := soon(t, "the end of the helper", over); err != nil {
			t.Error(err)
		}
	})
	return unixPeer{filepath.Join(folder, helperSocket), otherDesktop, func(string) (uint32, bool, error) { return here, true, nil }, id}, s
}

func runners(t *testing.T) map[string]Runner {
	peer, _ := helperHere(t, local(t), fakeIdentity{})
	return map[string]Runner{"own account": local(t), "helper": helperClient{peer.dial}.Runner(Posix)}
}

func TestExec(t *testing.T) {
	for name, r := range runners(t) {
		t.Run(name, func(t *testing.T) {
			client, _, _ := serve(t, Posix, r)
			run := func(e *shellv1.Exec) (*shellv1.Response, *text) {
				t.Helper()
				var got text
				r, err := client.Exec(t.Context(), e, got.add)
				if err != nil {
					t.Fatal(err)
				}
				return r, &got
			}
			for command, want := range map[string]struct {
				code     int32
				out, err string
			}{
				"echo out; echo err >&2; exit 3":             {3, "out\n", "err\n"},
				"exit 255":                                   {255, "", ""},
				"printf 'a b' | tr a-z A-Z":                  {0, "A B", ""},
				"cat; echo end":                              {0, "end\n", ""}, // no input
				"-v; true":                                   {0, "", "*"},
				"head -c 300000 /dev/zero | tr '\\0' x":      {0, strings.Repeat("x", 300000), ""},
				"echo \"$SHELL_TEST\"":                       {0, "old\n", ""},
				"[ -t 0 ] || [ -t 1 ] || echo 'no terminal'": {0, "no terminal\n", ""},
			} {
				r, got := run(&shellv1.Exec{Command: command})
				x := r.GetExecResult()
				if x == nil || x.ExitCode == nil || x.GetExitCode() != want.code || got.out.String() != want.out || want.err != "*" && got.err.String() != want.err {
					t.Errorf("%s: %v, %.50q, %.50q", command, r, got.out.String(), got.err.String())
				}
			}
			if r, got := run(&shellv1.Exec{Command: "pwd; echo \"$SHELL_TEST$B\"", Cwd: "/", Env: map[string]string{"SHELL_TEST": "new", "B": " c"}}); got.out.String() != "/\nnew c\n" {
				t.Errorf("%v, %q", r, got.out.String())
			}
			if r, _ := run(&shellv1.Exec{Command: "touch x", Cwd: "no such folder"}); r.GetError().GetCode() != shellv1.CodeExecFailed || !r.GetError().GetNotExecuted() {
				t.Error(r)
			}
			if r, _ := run(&shellv1.Exec{Command: "kill -TERM $$"}); r.GetExecResult().ExitCode != nil || r.GetExecResult().GetSignal() != "SIGTERM" || r.GetExecResult().GetCancelled() {
				t.Error(r)
			}
		})
	}
}

// job is a command with a child and a grandchild in the background, which all ignore
// polite signals. It writes the four process IDs, then "ready", and goes on until the file
// $OVER is there.
const job = `trap '' TERM HUP INT
sleep 1000 & echo $! $$
sh -c 'sleep 1000 & echo $! $$ ready; sleep 1000' &
while [ ! -e "$OVER" ]; do sleep 0.05; done
exit 4`

func pids(t *testing.T, out string) []int {
	t.Helper()
	list, _, ready := strings.Cut(out, "ready")
	if !ready {
		return nil
	}
	var all []int
	for _, field := range strings.Fields(list) {
		n, err := strconv.Atoi(field)
		if err != nil || n < 2 {
			t.Fatalf("no process ID: %q", out)
		}
		all = append(all, n)
	}
	return all
}

func gone(all []int) bool {
	return !slices.ContainsFunc(all, func(pid int) bool { return !ended(pid) })
}

// Whatever ends a command, its whole job ends, and soon.
func TestShellManagedJobDisconnect(t *testing.T) {
	type running struct {
		client *Client
		end    *Session
		cancel context.CancelFunc
		over   string
	}
	ends := map[string]struct {
		timeout uint64
		do      func(running)
		check   func(r *shellv1.Response, err error) bool
	}{
		"the agent disconnects": {0, func(r running) { r.client.Close() }, func(_ *shellv1.Response, err error) bool { return errors.Is(err, ErrLost) }},
		"the user disconnects": {0, func(r running) { r.end.End(shellv1.CodeCancelled) },
			func(r *shellv1.Response, err error) bool { return err == nil && r.GetExecResult().GetCancelled() }},
		"the target changes": {0, func(r running) { r.end.End(shellv1.CodeTargetClosed) },
			func(r *shellv1.Response, err error) bool { return err == nil && r.GetExecResult().GetCancelled() }},
		"cancel": {0, func(r running) { r.cancel() },
			func(r *shellv1.Response, err error) bool { return err == nil && r.GetExecResult().GetCancelled() }},
		"timeout": {1500, func(running) {},
			func(r *shellv1.Response, err error) bool { return err == nil && r.GetExecResult().GetTimedOut() }},
		"its shell ends": {0, func(r running) { _ = os.WriteFile(r.over, nil, 0o600) },
			func(r *shellv1.Response, err error) bool { return err == nil && r.GetExecResult().GetExitCode() == 4 }},
	}
	for name, r := range runners(t) {
		for what, c := range ends {
			t.Run(name+", "+what, func(t *testing.T) {
				t.Parallel()
				client, session, over := serve(t, Posix, r)
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				var got text
				file := filepath.Join(t.TempDir(), "over")
				var answer *shellv1.Response
				done := make(chan error, 1)
				go func() {
					var err error
					answer, err = client.Exec(ctx, &shellv1.Exec{Command: job, TimeoutMs: c.timeout, Env: map[string]string{"OVER": file}}, got.add)
					done <- err
					_, _ = client.Receive()
				}()
				var all []int
				eventually(t, "the job", func() bool { all = pids(t, got.stdout()); return all != nil })
				if len(all) != 4 {
					t.Fatalf("processes %v", all)
				}
				began := time.Now()
				c.do(running{client, session, cancel, file})
				if err := soon(t, "the answer", done); !c.check(answer, err) {
					t.Errorf("%v, %v", answer, err)
				}
				eventually(t, "the end of the job", func() bool { return gone(all) })
				if took := time.Since(began); took > 10*time.Second {
					t.Errorf("took %v", took)
				}
				client.Close()
				soon(t, "the session", over)
			})
		}

		// A full connection doesn't keep a job alive.
		t.Run(name+", nobody reads", func(t *testing.T) {
			t.Parallel()
			client, _, over := serve(t, Posix, r)
			file := filepath.Join(t.TempDir(), "pid")
			if err := client.Send(&shellv1.Request{RequestId: "a", Payload: &shellv1.RequestExec{Exec: &shellv1.Exec{Command: "echo $$ > '" + file + "'; yes"}}}); err != nil {
				t.Fatal(err)
			}
			var pid int
			eventually(t, "the job", func() bool {
				b, _ := os.ReadFile(file)
				pid, _ = strconv.Atoi(strings.TrimSpace(string(b)))
				return pid > 1
			})
			client.Close()
			soon(t, "the session", over)
			eventually(t, "the end of the job", func() bool { return gone([]int{pid}) })
		})
	}
}

// ended: the process is gone, or only waits for its parent to take notice.
func ended(pid int) bool {
	if errors.Is(syscall.Kill(pid, 0), syscall.ESRCH) {
		return true
	}
	b, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	return err == nil && strings.Contains(string(b), ") Z ")
}

// The desktop's end refuses whoever isn't the separate account, and that one when it has
// rights. The helper's end refuses whoever isn't an owner. Real sockets, real peers.
func TestShellApprovalIdentityBoundaryHelper(t *testing.T) {
	here := uint32(os.Getuid())
	if here == 0 {
		t.Skip("as root, every peer is refused")
	}
	marker := filepath.Join(t.TempDir(), "ran")
	command := Command{Text: "touch '" + marker + "'"}
	check := func(name string, peer unixPeer, want error, code shellv1.ErrorCode) {
		t.Helper()
		h := helperClient{peer.dial}
		targets, err := h.Probe(t.Context())
		if !errors.Is(err, want) || (err == nil) != slices.Equal(targets, []string{Posix}) {
			t.Errorf("%s: %v, %v", name, targets, err)
		}
		_, err = h.Runner(Posix).Run(t.Context(), command, func() {}, (&text{}).add)
		e := (*Error)(nil)
		if want == nil {
			if _, there := os.Stat(marker); err != nil || there != nil {
				t.Errorf("%s: %v, %v", name, err, there)
			}
			os.Remove(marker)
			return
		}
		if !errors.As(err, &e) || e.Code != code {
			t.Errorf("%s: %v", name, err)
		}
		if _, there := os.Stat(marker); there == nil {
			t.Errorf("%s: it ran", name)
		}
	}
	good, server := helperHere(t, local(t), fakeIdentity{})
	check("good", good, nil, 0)

	with := func(change func(*unixPeer)) unixPeer { p := good; change(&p); return p }
	check("no account", with(func(p *unixPeer) { p.lookup = func(string) (uint32, bool, error) { return 0, false, nil } }), ErrNotSetUp, shellv1.CodeHelperUnavailable)
	check("accounts unknown", with(func(p *unixPeer) {
		p.lookup = func(string) (uint32, bool, error) { return 0, false, errors.New("no answer") }
	}), ErrNotAnswering, shellv1.CodeHelperUnavailable)
	check("no helper", with(func(p *unixPeer) { p.socket += "x" }), ErrNotAnswering, shellv1.CodeHelperUnavailable)
	check("the user's own account", with(func(p *unixPeer) { p.self = here }), ErrUnsafe, shellv1.CodeIsolationDenied)
	check("another account", with(func(p *unixPeer) { p.lookup = func(string) (uint32, bool, error) { return here + 1, true, nil } }), ErrUnsafe, shellv1.CodeIsolationDenied)
	check("an approver", with(func(p *unixPeer) { p.id = fakeIdentity{approval: map[uint32]Approval{here: CanApprove}} }), ErrUnsafe, shellv1.CodeIsolationDenied)
	check("perhaps an approver", with(func(p *unixPeer) { p.id = fakeIdentity{approval: map[uint32]Approval{here: ApprovalUnknown}} }), ErrUnsafe, shellv1.CodeIsolationDenied)
	check("an admin", with(func(p *unixPeer) { p.id = fakeIdentity{privileged: map[uint32]bool{here: true}} }), ErrUnsafe, shellv1.CodeIsolationDenied)
	check("perhaps an admin", with(func(p *unixPeer) { p.id = fakeIdentity{broken: true} }), ErrUnsafe, shellv1.CodeIsolationDenied)
	if sound(fakeIdentity{}, 0, here) == nil {
		t.Error("root is sound")
	}

	// The helper's end.
	conn, err := net.Dial("unix", good.socket)
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
	for name, c := range map[string]struct {
		owners []uint32
		self   uint32
		id     fakeIdentity
	}{
		"not an owner":      {[]uint32{here + 1}, otherHelper, fakeIdentity{}},
		"itself":            {[]uint32{here}, here, fakeIdentity{}},
		"helper is root":    {[]uint32{here}, 0, fakeIdentity{}},
		"helper approves":   {[]uint32{here}, otherHelper, fakeIdentity{approval: map[uint32]Approval{otherHelper: CanApprove}}},
		"helper became one": {[]uint32{here}, otherHelper, fakeIdentity{privileged: map[uint32]bool{otherHelper: true}}},
	} {
		s := newHelperServer(helperConfig{Owners: c.owners}, c.self, c.id, says("never"))
		a, b := socketPair(t)
		refused := s.allowed(b) != nil || s.sound() != nil
		a.Close()
		b.Close()
		if !refused {
			t.Errorf("%s: not refused", name)
		}
	}
	// It checks itself again for each command.
	server.sound = func() error { return ErrUnsafe }
	check("no longer sound", good, ErrUnsafe, shellv1.CodeIsolationDenied)
}

func socketPair(t *testing.T) (a, b net.Conn) {
	t.Helper()
	fds, err := syscall.Socketpair(syscall.AF_UNIX, syscall.SOCK_STREAM, 0)
	if err != nil {
		t.Fatal(err)
	}
	for i, to := range []*net.Conn{&a, &b} {
		f := os.NewFile(uintptr(fds[i]), "socket")
		*to, err = net.FileConn(f)
		f.Close()
		if err != nil {
			t.Fatal(err)
		}
	}
	return a, b
}

func TestHelperConfig(t *testing.T) {
	self, path := uint32(os.Getuid()), filepath.Join(t.TempDir(), "config.json")
	for text, good := range map[string]bool{`{"owners":[1000,1001]}`: true, `{"owners":[]}`: false, `{"owners":[0]}`: false, `{}`: false, `x`: false} {
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := readHelperConfig(path, self); (err == nil) != good {
			t.Errorf("%s: %v", text, err)
		}
	}
	if err := os.WriteFile(path, []byte(`{"owners":[1000]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := readHelperConfig(path, self+1); err == nil {
		t.Error("took the config of another account")
	}
	if err := os.Chmod(path, 0o620); err != nil {
		t.Fatal(err)
	}
	if _, err := readHelperConfig(path, self); err == nil {
		t.Error("took a config that others can change")
	}
	link := path + ".link"
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if _, err := readHelperConfig(link, self); err == nil {
		t.Error("took a link")
	}
}

func TestInstallCommand(t *testing.T) {
	for program, want := range map[string]string{
		"/usr/bin/workfort":                     "sudo workfort shell-helper install",
		"/home/a/Work Fort/it's.AppImage":       `sudo '/home/a/Work Fort/it'\''s.AppImage' shell-helper install`,
		"/Applications/W.app/Contents/MacOS/wf": "sudo /Applications/W.app/Contents/MacOS/wf shell-helper install",
	} {
		if got := installCommand(program); got != want {
			t.Errorf("%s: %s", program, got)
		}
	}
}
