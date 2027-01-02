// SPDX-License-Identifier: Apache-2.0

package shellbridge

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

// patience is for what has to happen soon on a busy computer.
const patience = 30 * time.Second

// serve runs a session and returns the agent's end, and what Serve returned.
func serve(t *testing.T, dialect string, r Runner) (*Client, *Session, <-chan error) {
	t.Helper()
	agent, conn := net.Pipe()
	s := NewSession(conn, 7, dialect, r)
	over := make(chan error, 1)
	go func() { over <- s.Serve(context.Background()) }()
	c, err := Connect(agent)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c, s, over
}

func soon(t *testing.T, what string, done <-chan error) error {
	t.Helper()
	select {
	case err := <-done:
		return err
	case <-time.After(patience):
		t.Fatalf("%s: not in time", what)
		return nil
	}
}

func eventually(t *testing.T, what string, is func() bool) {
	t.Helper()
	for end := time.Now().Add(patience); !is(); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("%s: not in time", what)
		}
	}
}

// text collects output.
type text struct {
	mu       sync.Mutex
	out, err bytes.Buffer
}

func (x *text) add(stream shellv1.OutputStream, data []byte) error {
	x.mu.Lock()
	defer x.mu.Unlock()
	if stream == shellv1.Stderr {
		x.err.Write(data)
	} else {
		x.out.Write(data)
	}
	return nil
}

func (x *text) stdout() string {
	x.mu.Lock()
	defer x.mu.Unlock()
	return x.out.String()
}

// fakePlatform has one runner for each account.
type fakePlatform struct {
	shells   []string
	approval atomic.Int32
	helper   Helper
	// own counts what ran as the user's own account.
	own     atomic.Int32
	guarded atomic.Bool
	run     Runner
}

func (p *fakePlatform) Shells(context.Context) ([]string, error) { return p.shells, nil }
func (p *fakePlatform) Approval() Approval                       { return Approval(p.approval.Load()) }
func (p *fakePlatform) Helper() Helper                           { return p.helper }
func (p *fakePlatform) InstallCommand() string                   { return "install" }
func (p *fakePlatform) Runner(_ string, guarded bool) Runner {
	p.own.Add(1)
	p.guarded.Store(guarded)
	return p.run
}

type fakeHelper struct {
	err    error
	shells []string
	run    Runner
}

func (h fakeHelper) Probe(context.Context) ([]string, error) { return h.shells, h.err }
func (h fakeHelper) Runner(string) Runner {
	if h.err != nil {
		return failing{helperRefusal(h.err)}
	}
	return h.run
}

type failing struct{ err error }

func (f failing) Run(context.Context, Command, func(), Output) (Result, error) {
	return Result{}, f.err
}

// says writes its text, and ends at once.
type says string

func (s says) Run(_ context.Context, _ Command, started func(), output Output) (Result, error) {
	started()
	if s != "" {
		_ = output(shellv1.Stdout, []byte(s))
	}
	return Result{ExitCode: new(int32)}, nil
}

// hangs until it is told to end.
type hangs struct{}

func (hangs) Run(ctx context.Context, _ Command, started func(), _ Output) (Result, error) {
	started()
	<-ctx.Done()
	return Result{Killed: true}, nil
}

func manager(t *testing.T, p Platform, log *bytes.Buffer) *Manager {
	t.Helper()
	var generation atomic.Uint64
	return NewManager(p, t.TempDir(), func() (uint64, error) { return generation.Add(1), nil }, slog.New(slog.NewTextHandler(log, nil)))
}

func through(t *testing.T, m *Manager, dialect string) (*Client, <-chan error) {
	t.Helper()
	agent, conn := net.Pipe()
	over := make(chan error, 1)
	go func() { over <- m.Serve(context.Background(), conn, dialect, "agent-1") }()
	c, err := Connect(agent)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c, over
}

// The account of a session is the user's choice and nothing else runs in its place.
func TestShellApprovalIdentityBoundary(t *testing.T) {
	exec := &shellv1.Exec{Command: "secret-command"}
	cases := []struct {
		name     string
		account  Account
		approval Approval
		helper   error
		out      string
		code     shellv1.ErrorCode
		own      int32
	}{
		{"separate", Separate, CanApprove, nil, "helper", 0, 0},
		{"separate, missing", Separate, CannotApprove, ErrNotSetUp, "", shellv1.CodeHelperUnavailable, 0},
		{"separate, silent", Separate, CannotApprove, ErrNotAnswering, "", shellv1.CodeHelperUnavailable, 0},
		{"separate, unsafe", Separate, CannotApprove, ErrUnsafe, "", shellv1.CodeIsolationDenied, 0},
		{"own, not an approver", OwnUnlessApprover, CannotApprove, nil, "own", 0, 1},
		{"own, an approver", OwnUnlessApprover, CanApprove, nil, "", shellv1.CodeIsolationDenied, 0},
		{"own, not known", OwnUnlessApprover, ApprovalUnknown, nil, "", shellv1.CodeIsolationDenied, 0},
		{"own always, an approver", Own, CanApprove, nil, "own", 0, 1},
		{"none chosen", "", CannotApprove, nil, "", shellv1.CodeIsolationDenied, 0},
		{"not a mode", "root", CannotApprove, nil, "", shellv1.CodeIsolationDenied, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var log bytes.Buffer
			p := &fakePlatform{shells: []string{Posix}, helper: fakeHelper{c.helper, []string{Posix}, says("helper")}, run: says("own")}
			p.approval.Store(int32(c.approval))
			m := manager(t, p, &log)
			m.Refresh(t.Context())
			m.SetAccount(c.account)
			client, over := through(t, m, Posix)
			var got text
			r, err := client.Exec(t.Context(), exec, got.add)
			if err != nil {
				t.Fatal(err)
			}
			if got.stdout() != c.out || r.GetError().GetCode() != c.code || c.code != 0 && !r.GetError().GetNotExecuted() || p.own.Load() != c.own {
				t.Errorf("%q, %v, %d as the user", got.stdout(), r, p.own.Load())
			}
			if c.account == OwnUnlessApprover && c.own == 1 && !p.guarded.Load() {
				t.Error("the shell doesn't check the approver by itself")
			}
			client.Close()
			soon(t, "the end", over)
			if text := log.String(); strings.Contains(text, "secret-command") || !strings.Contains(text, "recipient=agent-1") {
				t.Errorf("logged %s", text)
			}
		})
	}

	t.Run("a right that comes later", func(t *testing.T) {
		p := &fakePlatform{shells: []string{Posix}, helper: fakeHelper{err: ErrNotSetUp}, run: says("own")}
		p.approval.Store(int32(CannotApprove))
		m := manager(t, p, &bytes.Buffer{})
		m.SetAccount(OwnUnlessApprover)
		client, _ := through(t, m, Posix)
		if r, err := client.Exec(t.Context(), exec, (&text{}).add); err != nil || r.GetExecResult() == nil {
			t.Fatal(r, err)
		}
		p.approval.Store(int32(CanApprove))
		if r, err := client.Exec(t.Context(), exec, (&text{}).add); err != nil || r.GetError().GetCode() != shellv1.CodeIsolationDenied {
			t.Error(r, err)
		}
	})

	t.Run("what the user can choose", func(t *testing.T) {
		for _, c := range []struct {
			helper   error
			approval Approval
			want     Account
		}{
			{nil, CanApprove, Separate}, {ErrNotSetUp, CannotApprove, OwnUnlessApprover},
			{ErrNotSetUp, CanApprove, ""}, {ErrNotAnswering, ApprovalUnknown, ""}, {ErrUnsafe, CanApprove, ""},
		} {
			p := &fakePlatform{helper: fakeHelper{err: c.helper}}
			p.approval.Store(int32(c.approval))
			s := manager(t, p, &bytes.Buffer{}).Refresh(t.Context())
			if got := s.Default(); got != c.want || s.Allows(Separate) != (c.helper == nil) || s.Allows(OwnUnlessApprover) != (c.approval == CannotApprove) || !s.Allows(Own) {
				t.Errorf("%v, %v: %+v, default %q", c.helper, c.approval, s, got)
			}
		}
	})
}

// Another account ends what runs, at once, and nothing of the old one goes on.
func TestChangedAccountEndsSessions(t *testing.T) {
	p := &fakePlatform{shells: []string{Posix}, helper: fakeHelper{nil, []string{Posix}, says("helper")}, run: hangs{}}
	p.approval.Store(int32(CannotApprove))
	m := manager(t, p, &bytes.Buffer{})
	m.Refresh(t.Context())
	m.SetAccount(Own)
	client, over := through(t, m, Posix)
	started := make(chan error, 1)
	go func() {
		r, err := client.Exec(context.Background(), &shellv1.Exec{Command: "x"}, (&text{}).add)
		if err == nil && !r.GetExecResult().GetCancelled() {
			err = errors.New(r.String())
		}
		started <- err
		_, _ = client.Receive() // the last frame
	}()
	eventually(t, "the start", func() bool { return p.own.Load() == 1 })
	m.SetAccount(Separate)
	select {
	case err := <-over:
		if e := (*Error)(nil); !errors.As(err, &e) || e.Code != shellv1.CodeTargetClosed {
			t.Error(err)
		}
	case <-time.After(patience):
		t.Fatal("SetAccount returned before the session was over")
	}
	if err := soon(t, "the answer", started); err != nil {
		t.Error(err)
	}
	m.mu.Lock()
	left := len(m.sessions)
	m.mu.Unlock()
	if left != 0 {
		t.Errorf("%d sessions left", left)
	}
}

func TestList(t *testing.T) {
	shells := []string{PowerShell, "wsl:Ubuntu-26.04", "wsl:archlinux", "wsl:old"}
	noShell := refuse(shellv1.CodeExecFailed, "")
	noShell.noShell = true
	p := &fakePlatform{shells: shells, helper: fakeHelper{nil, shells[:2], says("")}, run: failing{noShell}}
	p.approval.Store(int32(CanApprove))
	m := manager(t, p, &bytes.Buffer{})
	problems := func() string {
		t.Helper()
		m.Refresh(t.Context())
		list, err := m.List(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		var all []string
		for i, s := range list {
			if s.Dialect != shells[i] || !strings.HasSuffix(s.Serial, ":"+s.Dialect) {
				t.Errorf("%+v", s)
			}
			all = append(all, s.Label+"="+string(s.Problem))
		}
		return strings.Join(all, ",")
	}
	check := func(a Account, want string) {
		t.Helper()
		m.SetAccount(a)
		if got := problems(); got != want {
			t.Errorf("%s: %s, want %s", a, got, want)
		}
	}
	check("", "PowerShell=not_available,Ubuntu 26.04=not_available,Arch Linux=not_available,old=not_available")
	check(Separate, "PowerShell=,Ubuntu 26.04=,Arch Linux=not_with_account,old=not_with_account")
	check(OwnUnlessApprover, "PowerShell=not_available,Ubuntu 26.04=not_available,Arch Linux=not_available,old=not_available")
	check(Own, "PowerShell=,Ubuntu 26.04=,Arch Linux=,old=")

	client, _ := through(t, m, "wsl:old")
	if r, err := client.Exec(t.Context(), &shellv1.Exec{Command: "x"}, (&text{}).add); err != nil || r.GetError() == nil {
		t.Fatal(r, err)
	}
	check(Own, "PowerShell=,Ubuntu 26.04=,Arch Linux=,old=no_start")
	p.run = says("")
	if r, err := client.Exec(t.Context(), &shellv1.Exec{Command: "x"}, (&text{}).add); err != nil || r.GetExecResult() == nil {
		t.Fatal(r, err)
	}
	check(Own, "PowerShell=,Ubuntu 26.04=,Arch Linux=,old=")

	// The same computer keeps its ID.
	again := NewManager(p, filepath.Dir(m.idFile), m.generation, slog.New(slog.DiscardHandler))
	a, _ := m.List(t.Context())
	b, err := again.List(t.Context())
	if err != nil || a[0].Serial != b[0].Serial {
		t.Errorf("%v, %v, %v", a, b, err)
	}
}

func TestWindowsInstallCommand(t *testing.T) {
	if got, want := windowsInstallCommand(`C:\It's\WorkFort.exe`, "S-1-5-21-1"), `& 'C:\It''s\WorkFort.exe' shell-helper install --owner S-1-5-21-1 | Out-Host`; got != want {
		t.Error(got)
	}
}
