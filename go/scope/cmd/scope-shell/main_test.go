// SPDX-License-Identifier: Apache-2.0

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/shellbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

// fakeShell answers by the text of the command.
type fakeShell struct{ got chan shellbridge.Command }

func (f fakeShell) Run(ctx context.Context, c shellbridge.Command, started func(), output shellbridge.Output) (shellbridge.Result, error) {
	f.got <- c
	code := int32(0)
	switch {
	case c.Text == "denied":
		return shellbridge.Result{}, &shellbridge.Error{Code: shellv1.CodeIsolationDenied, Message: "no", NotExecuted: true}
	case c.Text == "lost":
		started()
		return shellbridge.Result{}, &shellbridge.Error{Code: shellv1.CodeHelperUnavailable, Message: "gone"}
	}
	started()
	_ = output(shellv1.Stdout, []byte("out\x00\xff"))
	_ = output(shellv1.Stderr, []byte("warning"))
	switch c.Text {
	case "fail":
		code = 7
	case "hang":
		<-ctx.Done()
		return shellbridge.Result{Killed: true}, nil
	case "signal":
		return shellbridge.Result{Signal: "SIGSEGV"}, nil
	}
	return shellbridge.Result{ExitCode: &code}, nil
}

// lent serves a shell over TCP, and lists it.
func lent(t *testing.T) (env func(string) string, got chan shellbridge.Command) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	got = make(chan shellbridge.Command, 8)
	go func() {
		for generation := uint64(1); ; generation++ {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			go shellbridge.NewSession(conn, generation, "wsl:Ubuntu", fakeShell{got}).Serve(context.Background())
		}
	}()
	path := filepath.Join(t.TempDir(), "endpoints.json")
	text := `{"revision":"2","endpoints":[{"lease_id":"l","kind":"shell","endpoint":"` + l.Addr().String() + `","until_revoked":true}]}`
	if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	return func(k string) string { return map[string]string{devicesEnv: path}[k] }, got
}

func report(t *testing.T, b []byte) (out output) {
	t.Helper()
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &out); err != nil {
		t.Fatalf("%v: %q", err, b)
	}
	return out
}

func TestExec(t *testing.T) {
	env, got := lent(t)
	do := func(ctx context.Context, stdin string, args ...string) (code int, stdout, stderr string) {
		var o, e bytes.Buffer
		code = run(ctx, args, env, strings.NewReader(stdin), &o, &e)
		return code, o.String(), e.String()
	}
	// A command that went well: its output and nothing else.
	code, stdout, stderr := do(t.Context(), "", "exec", "--cwd", "/srv", "--env", "A=b=c", "--env", "E=", "--timeout", "90s", "--", "ls", "-l", "--endpoint")
	if c := <-got; code != exitOK || stdout != "out\x00\xff" || stderr != "warning" || c.Text != "ls -l --endpoint" || c.Cwd != "/srv" || c.Env["A"] != "b=c" || len(c.Env) != 2 {
		t.Errorf("%d, %q, %q, %+v", code, stdout, stderr, c)
	}
	code, _, _ = do(t.Context(), "echo 'a\nb'\n", "exec", "--command-stdin")
	if c := <-got; code != exitOK || c.Text != "echo 'a\nb'\n" {
		t.Errorf("%d, %+v", code, c)
	}
	for command, want := range map[string]struct {
		effects, code string
		is            func(output) bool
	}{
		"fail":   {"completed", "", func(o output) bool { return o.ExitCode != nil && *o.ExitCode == 7 }},
		"signal": {"completed", "", func(o output) bool { return o.ExitCode == nil && o.Signal == "SIGSEGV" }},
		"denied": {"none", "ISOLATION_DENIED", func(o output) bool { return o.Error.NotExecuted }},
		"lost":   {"unknown", "HELPER_UNAVAILABLE", func(o output) bool { return !o.Error.NotExecuted }},
	} {
		code, _, stderr := do(t.Context(), "", "exec", "--", command)
		<-got
		o := report(t, []byte(stderr))
		name := ""
		if o.Error != nil {
			name = o.Error.Code
		}
		if code != exitFailed || o.OK || o.Effects != want.effects || name != want.code || !want.is(o) {
			t.Errorf("%s: %d, %s", command, code, stderr)
		}
	}
	code, _, stderr = do(t.Context(), "", "exec", "--timeout", "20ms", "--", "hang")
	if o := report(t, []byte(stderr)); code != exitFailed || !o.TimedOut || o.Cancelled || !strings.HasPrefix(stderr, "warning\n{") {
		t.Errorf("%d, %s", code, stderr)
	}
	<-got
	ctx, cancel := context.WithCancel(t.Context())
	go func() { <-got; cancel() }()
	code, _, stderr = do(ctx, "", "exec", "--", "hang")
	if o := report(t, []byte(stderr)); code != exitFailed || !o.Cancelled || o.Effects != "unknown" {
		t.Errorf("%d, %s", code, stderr)
	}
}

type broken struct{}

func (broken) Write([]byte) (int, error) { return 0, errors.New("no space") }

func TestOutputThatCantBeWritten(t *testing.T) {
	env, _ := lent(t)
	var stderr bytes.Buffer
	if code := run(t.Context(), []string{"exec", "--", "hang"}, env, nil, broken{}, &stderr); code != exitFailed || report(t, stderr.Bytes()).Error.Code != "OUTPUT_FAILED" {
		t.Errorf("%d, %s", code, stderr.String())
	}
}

func TestInfo(t *testing.T) {
	env, _ := lent(t)
	var stdout, stderr bytes.Buffer
	code := run(t.Context(), []string{"info"}, env, nil, &stdout, &stderr)
	if o := report(t, stdout.Bytes()); code != exitOK || !o.OK || o.Dialect != "wsl:Ubuntu" || len(o.Capabilities) != 1 || o.Capabilities[0] != "EXEC" || o.MaxCommandBytes == 0 || stderr.Len() != 0 {
		t.Errorf("%d, %s, %s", code, stdout.String(), stderr.String())
	}
}

// What hangs up, or is no shell, ends the run with 3, and nothing is sent again.
func TestLost(t *testing.T) {
	devicesFile = filepath.Join(t.TempDir(), "none")
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	hello := &shellv1.Hello{ProtocolVersion: 1, SessionGeneration: 3, Capabilities: &shellv1.Capabilities{}, MaxFrameBytes: 1 << 20, MaxCommandBytes: 100, MaxOutputChunkBytes: 100, Dialect: "posix"}
	run1 := func(serve func(net.Conn), command string) (int, output) {
		t.Helper()
		go func() {
			if conn, err := l.Accept(); err == nil {
				_ = conn.SetDeadline(time.Now().Add(20 * time.Second))
				serve(conn)
				conn.Close()
			}
		}()
		var stderr bytes.Buffer
		code := run(t.Context(), []string{"--endpoint", l.Addr().String(), "exec", "--", command}, func(string) string { return "" }, nil, &stderr, &stderr)
		return code, report(t, stderr.Bytes())
	}
	if code, o := run1(func(net.Conn) {}, "x"); code != exitLost || o.Error.Code != "NOT_CONNECTED" || o.Effects != "none" {
		t.Errorf("%d, %+v", code, o.Error)
	}
	if code, o := run1(func(c net.Conn) {
		_ = shellbridge.WriteMessage(c, shellbridge.MaxHelloBytes, hello)
		_ = shellbridge.ReadMessage(c, shellbridge.MaxRequestBytes, &shellv1.Request{})
	}, "x"); code != exitLost || o.Error.Code != "CONNECTION_LOST" || o.Effects != "unknown" {
		t.Errorf("%d, %+v", code, o.Error)
	}
	if code, o := run1(func(c net.Conn) { _ = shellbridge.WriteMessage(c, shellbridge.MaxHelloBytes, hello) }, strings.Repeat("x", 101)); code != exitUsage || o.Effects != "none" {
		t.Errorf("%d, %+v", code, o.Error)
	}
}

func TestUsage(t *testing.T) {
	for _, args := range [][]string{
		{}, {"what"}, {"exec"}, {"exec", "ls"}, {"exec", "--"}, {"exec", "--", " "}, {"exec", "--command-stdin", "--", "ls"}, {"exec", "--command-stdin"},
		{"exec", "--timeout", "0s", "--", "ls"}, {"exec", "--timeout", "-1s", "--", "ls"}, {"exec", "--env", "A", "--", "ls"}, {"exec", "--env", "=1", "--", "ls"},
		{"info", "x"}, {"--endpoint", "", "info"}, {"--endpoint", "localhost:1", "exec", "--", "ls"}, {"exec", "--mode", "own", "--", "ls"}, {"exec", "--user", "root", "--", "ls"},
	} {
		var stdout, stderr bytes.Buffer
		if code := run(t.Context(), args, func(string) string { return "" }, strings.NewReader(""), &stdout, &stderr); code != exitUsage || report(t, append(stdout.Bytes(), stderr.Bytes()...)).Error.Code != "USAGE" {
			t.Errorf("%q: %d, %s%s", args, code, stdout.String(), stderr.String())
		}
	}
	for _, arg := range []string{"--help", "help", "--version"} {
		var stdout bytes.Buffer
		if code := run(t.Context(), []string{arg}, func(string) string { return "" }, nil, &stdout, &stdout); code != exitOK || !strings.Contains(stdout.String(), "scope-shell") {
			t.Errorf("%s: %d", arg, code)
		}
	}
}
