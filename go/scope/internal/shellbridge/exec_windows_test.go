// SPDX-License-Identifier: Apache-2.0

package shellbridge

import (
	"context"
	"errors"
	"net"
	"os"
	"strconv"
	"strings"
	"testing"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

func powershell() Runner { return windowsShell{dialect: PowerShell, env: os.Environ} }

func TestPowerShell(t *testing.T) {
	client, _, _ := serve(t, PowerShell, powershell())
	for _, c := range []struct {
		exec *shellv1.Exec
		code int32
		out  string
	}{
		{&shellv1.Exec{Command: "'out'; exit 3"}, 3, "out"},
		{&shellv1.Exec{Command: "cmd /c exit 5"}, 5, ""},
		{&shellv1.Exec{Command: "cmd /c exit 5; 'on'"}, 0, "on"},
		{&shellv1.Exec{Command: "throw 'x'"}, 1, ""},
		{&shellv1.Exec{Command: "if ("}, 1, ""},
		{&shellv1.Exec{Command: "\"gr\u00fc\u00dfe $env:A\" # note", Env: map[string]string{"A": `"b" c`}}, 0, "gr\u00fc\u00dfe \"b\" c"},
		{&shellv1.Exec{Command: "(Get-Location).Path", Cwd: system32()}, 0, system32()},
		{&shellv1.Exec{Command: "'" + strings.Repeat("x", 100_000) + "'.Length"}, 0, "100000"}, // longer than a command line
	} {
		var got text
		r, err := client.Exec(t.Context(), c.exec, got.add)
		if err != nil {
			t.Fatal(err)
		}
		if x := r.GetExecResult(); x == nil || x.ExitCode == nil || x.GetExitCode() != c.code || !strings.EqualFold(strings.TrimSpace(got.stdout()), c.out) {
			t.Errorf("%.60s: %v, %.80q, %.200q", c.exec.GetCommand(), r, got.stdout(), got.err.String())
		}
	}
	r, err := client.Exec(t.Context(), &shellv1.Exec{Command: "1", Cwd: `C:\no such folder`}, (&text{}).add)
	if err != nil || r.GetError().GetCode() != shellv1.CodeExecFailed || !r.GetError().GetNotExecuted() {
		t.Error(r, err)
	}
}

// job starts a process beside the shell, and says both IDs.
const job = `$p = Start-Process ping -ArgumentList '-n','1000','127.0.0.1' -PassThru -WindowStyle Hidden
"$PID $($p.Id) ready"
`

func running(pid int) bool {
	h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)
	var code uint32
	return windows.GetExitCodeProcess(h, &code) == nil && code == 259 // STILL_ACTIVE
}

// Whatever ends a command, its whole job ends, and soon.
func TestShellManagedJobDisconnect(t *testing.T) {
	for name, c := range map[string]struct {
		more string
		do   func(*Client, *Session, context.CancelFunc)
	}{
		"the agent disconnects": {"Start-Sleep 1000", func(c *Client, _ *Session, _ context.CancelFunc) { c.Close() }},
		"the target changes":    {"Start-Sleep 1000", func(_ *Client, s *Session, _ context.CancelFunc) { s.End(shellv1.CodeTargetClosed) }},
		"cancel":                {"Start-Sleep 1000", func(_ *Client, _ *Session, cancel context.CancelFunc) { cancel() }},
		"its shell ends":        {"Start-Sleep 1", func(*Client, *Session, context.CancelFunc) {}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			client, session, over := serve(t, PowerShell, powershell())
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var got text
			done := make(chan error, 1)
			go func() {
				_, err := client.Exec(ctx, &shellv1.Exec{Command: job + c.more}, got.add)
				done <- err
				_, _ = client.Receive()
			}()
			var pids []int
			eventually(t, "the job", func() bool {
				list, _, ready := strings.Cut(got.stdout(), "ready")
				if !ready {
					return false
				}
				pids = nil
				for _, field := range strings.Fields(list) {
					n, err := strconv.Atoi(field)
					if err != nil {
						t.Fatalf("no process ID: %q", list)
					}
					pids = append(pids, n)
				}
				return true
			})
			if len(pids) != 2 {
				t.Fatalf("processes %v", pids)
			}
			c.do(client, session, cancel)
			_ = soon(t, "the answer", done)
			eventually(t, "the end of the job", func() bool { return !running(pids[0]) && !running(pids[1]) })
			client.Close()
			soon(t, "the session", over)
		})
	}
}

// The desktop's end refuses a pipe of anyone but the separate account, and the user's own.
func TestShellApprovalIdentityBoundaryHelper(t *testing.T) {
	self, err := currentSID()
	if err != nil {
		t.Fatal(err)
	}
	if err := soundSID(self, self); !errors.Is(err, ErrUnsafe) {
		t.Errorf("the user's own account: %v", err)
	}
	system, err := windows.StringToSid("S-1-5-18")
	if err != nil {
		t.Fatal(err)
	}
	if err := soundSID(system, self); !errors.Is(err, ErrUnsafe) {
		t.Errorf("SYSTEM: %v", err)
	}

	// A helper as this account answers over a real pipe, and isn't taken for the other one.
	name := `\\.\pipe\workfort-shell-test-` + strconv.Itoa(os.Getpid())
	l, err := winio.ListenPipe(name, &winio.PipeConfig{SecurityDescriptor: pipeSecurity(self, []*windows.SID{self})})
	if err != nil {
		t.Fatal(err)
	}
	s := &helperServer{allowed: func(net.Conn) error { return nil }, sound: func() error { return nil },
		targets: func(context.Context) ([]string, error) { return []string{PowerShell}, nil }, runner: func(string) Runner { return powershell() }}
	ctx, cancel := context.WithCancel(context.Background())
	over := make(chan error, 1)
	go func() { over <- s.serve(ctx, l) }()
	defer func() { cancel(); _ = soon(t, "the helper", over) }()
	dial := func(want *windows.SID) helperClient {
		return helperClient{func(ctx context.Context) (net.Conn, error) {
			conn, err := winio.DialPipeAccess(ctx, name, pipeAccess)
			if err != nil {
				return nil, err
			}
			if err := ownedBy(conn, want); err != nil {
				conn.Close()
				return nil, err
			}
			return conn, nil
		}}
	}
	if targets, err := dial(self).Probe(t.Context()); err != nil || len(targets) != 1 {
		t.Errorf("%v, %v", targets, err)
	}
	var got text
	if r, err := dial(self).Runner(PowerShell).Run(t.Context(), Command{Text: "'hi'"}, func() {}, got.add); err != nil || r.ExitCode == nil || strings.TrimSpace(got.stdout()) != "hi" {
		t.Errorf("%+v, %v, %q", r, err, got.stdout())
	}
	if _, err := dial(system).Probe(t.Context()); !errors.Is(err, ErrUnsafe) {
		t.Errorf("another owner: %v", err)
	}
	_, err = dial(system).Runner(PowerShell).Run(t.Context(), Command{Text: "1"}, func() { t.Error("it ran") }, got.add)
	if e := (*Error)(nil); !errors.As(err, &e) || e.Code != shellv1.CodeIsolationDenied {
		t.Errorf("another owner: %v", err)
	}
}
