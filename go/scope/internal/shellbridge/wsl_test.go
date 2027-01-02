// SPDX-License-Identifier: Apache-2.0

//go:build linux

package shellbridge

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"unicode/utf16"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

// inDistro runs the script as wsl.exe would, in this Linux.
func inDistro(t *testing.T, c Command, guarded bool) (in io.WriteCloser, got *text, said *wslOutput, wait func() int) {
	t.Helper()
	got = &text{}
	said = &wslOutput{mark: "MARK", started: func() {}, output: got.add}
	cmd := exec.Command("/bin/sh", "-s")
	cmd.Stdout, cmd.Stderr = to{said, shellv1.Stdout}, to{said, shellv1.Stderr}
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(in, wslScript(c, guarded, "MARK")); err != nil {
		t.Fatal(err)
	}
	return in, got, said, func() int {
		t.Helper()
		over := make(chan error, 1)
		go func() { _ = cmd.Wait(); over <- nil }()
		soon(t, "the end of the shell", over)
		return cmd.ProcessState.ExitCode()
	}
}

type to struct {
	out    *wslOutput
	stream shellv1.OutputStream
}

func (w to) Write(p []byte) (int, error) { return len(p), w.out.add(w.stream, p) }

func TestWSLScript(t *testing.T) {
	if _, err := exec.LookPath("setsid"); err != nil {
		t.Skip("no setsid")
	}
	t.Run("commands", func(t *testing.T) {
		long := strings.Repeat("x", maxCommand-10)
		for _, c := range []struct {
			Command
			out, err string
			code     int
		}{
			{Command{Text: "echo out; echo 'err' >&2; exit 3"}, "out\n", "err\n", 3},
			{Command{Text: "cat; pwd", Cwd: "/"}, "/\n", "", 0},
			{Command{Text: "echo \"$A $B\"", Env: map[string]string{"A": "it's", "B": "a\nb; exit 9"}}, "it's a\nb; exit 9\n", "", 0},
			{Command{Text: "printf %s \"$0\"; echo ' # \\ \"'\n"}, "/bin/sh # \\ \"\n", "", 0},
			{Command{Text: "-x; true"}, "", "*", 0},
			{Command{Text: "echo " + long}, long + "\n", "", 0},
		} {
			_, got, said, wait := inDistro(t, c.Command, false)
			code := wait()
			if e := said.refusal(); e != nil || code != c.code || got.out.String() != c.out || c.err != "*" && got.err.String() != c.err {
				t.Errorf("%.60s: %v, %d, %.60q, %.60q", c.Text, e, code, got.out.String(), got.err.String())
			}
		}
	})
	t.Run("not started", func(t *testing.T) {
		_, got, said, wait := inDistro(t, Command{Text: "echo ran", Cwd: "no such folder"}, false)
		wait()
		if e := said.refusal(); e == nil || e.Code != shellv1.CodeExecFailed || e.noShell || got.stdout() != "" {
			t.Errorf("%v, %q", e, got.stdout())
		}
		// What wsl.exe itself says stays here.
		said = &wslOutput{mark: "MARK", output: got.add}
		_ = said.add(shellv1.Stdout, []byte("There is no distribution with the supplied name."))
		if e := said.refusal(); e == nil || !e.noShell || got.stdout() != "" {
			t.Errorf("%v, %q", e, got.stdout())
		}
		for what, code := range map[byte]shellv1.ErrorCode{wslGuarded: shellv1.CodeIsolationDenied, wslNoJob: shellv1.CodeExecFailed} {
			said := &wslOutput{mark: "MARK", output: got.add}
			_ = said.add(shellv1.Stdout, []byte("MA"))
			_ = said.add(shellv1.Stdout, []byte("RK"))
			_ = said.add(shellv1.Stdout, []byte{what})
			if e := said.refusal(); e == nil || e.Code != code || !e.NotExecuted {
				t.Errorf("%c: %v", what, e)
			}
		}
	})
	t.Run("the input's end kills the job", func(t *testing.T) {
		file := filepath.Join(t.TempDir(), "over")
		in, got, _, wait := inDistro(t, Command{Text: job, Env: map[string]string{"OVER": file}}, false)
		var all []int
		eventually(t, "the job", func() bool { all = pids(t, got.stdout()); return all != nil })
		in.Close()
		wait()
		eventually(t, "the end of the job", func() bool { return gone(all) })
	})
	t.Run("nothing is left after the shell", func(t *testing.T) {
		file := filepath.Join(t.TempDir(), "over")
		_, got, _, wait := inDistro(t, Command{Text: job, Env: map[string]string{"OVER": file}}, false)
		var all []int
		eventually(t, "the job", func() bool { all = pids(t, got.stdout()); return all != nil })
		if err := os.WriteFile(file, nil, 0o600); err != nil {
			t.Fatal(err)
		}
		if code := wait(); code != 4 {
			t.Errorf("exit %d", code)
		}
		eventually(t, "the end of the job", func() bool { return gone(all) })
	})
	if guard := wslScript(Command{Text: "x"}, true, "M"); !strings.Contains(guard, "sudo-approver.toml") || strings.Contains(wslScript(Command{Text: "x"}, false, "M"), "sudo-approver") {
		t.Error("the check for an approver is missing, or always there")
	}
}

func TestWSLDistros(t *testing.T) {
	var wide []byte
	for _, u := range utf16.Encode([]rune("Ubuntu-26.04\r\nMy distro\r\narchlinux\r\n\r\n")) {
		wide = append(wide, byte(u), byte(u>>8))
	}
	want := []string{"My distro", "Ubuntu-26.04", "archlinux"}
	for name, out := range map[string][]byte{"UTF-16": wide, "UTF-8": []byte("Ubuntu-26.04\narchlinux\nMy distro\n")} {
		if got := wslDistros(out); !slices.Equal(got, want) {
			t.Errorf("%s: %q", name, got)
		}
	}
}
