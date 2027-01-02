// SPDX-License-Identifier: Apache-2.0

package shellbridge

import (
	"bytes"
	"maps"
	"slices"
	"strings"
	"sync"
	"unicode/utf16"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

// A command in a WSL distro is a job of Linux, which ending wsl.exe alone may leave behind.
// So /bin/sh in the distro gets wslScript on its input. That starts the command in a session
// of its own, and kills its process group when it ends or when the input does: that is how
// Windows ends the job, also when this program is gone. The distro itself goes on.

// What the script says first, after a mark that nothing else prints.
const (
	wslStarted = 's'
	wslNoCwd   = 'c'
	wslGuarded = 'g' // a sudo approver is there, and guarded was asked for
	wslNoJob   = 'j' // there is no setsid
)

// wslScript is for the input of /bin/sh. Its text is read as a whole before it runs, as the
// command's watcher needs the rest of the input.
func wslScript(c Command, guarded bool, mark string) string {
	var b strings.Builder
	line := func(parts ...string) { b.WriteString(strings.Join(parts, "") + "\n") }
	say := func(what byte) string { return "printf '%s' " + quote(mark+string(what)) }
	line("{")
	if guarded {
		line("if [ -e /etc/workfort/sudo-approver.toml ] || [ -L /etc/workfort/sudo-approver.toml ] || [ -e /run/workfort-sudo-approver/approver.sock ]; then ", say(wslGuarded), "; exit 0; fi")
	}
	line("command -v setsid >/dev/null 2>&1 || { ", say(wslNoJob), "; exit 0; }")
	line(`cd "${HOME:-/}" 2>/dev/null || cd /`)
	if c.Cwd != "" {
		cwd := c.Cwd
		if !strings.HasPrefix(cwd, "/") {
			cwd = "./" + cwd // not an option, and not "-"
		}
		line("CDPATH= cd ", quote(cwd), " 2>/dev/null || { ", say(wslNoCwd), "; exit 0; }")
	}
	line("exec 3<&0 </dev/null")
	line(say(wslStarted))
	line("(")
	line("exec 3<&-")
	// env takes any name; export would not.
	args := []string{"exec", "setsid", "env"}
	for _, name := range slices.Sorted(maps.Keys(c.Env)) {
		args = append(args, quote(name+"="+c.Env[name]))
	}
	text := c.Text
	if strings.HasPrefix(text, "-") || strings.HasPrefix(text, "+") {
		text = " " + text
	}
	line(strings.Join(append(args, "/bin/sh", "-c", quote(text)), " "))
	line(") &")
	line("job=$!")
	line(`(cat <&3; kill -KILL "-$job") >/dev/null 2>&1 &`)
	line("exec 3<&-")
	line(`wait "$job"; code=$?`)
	line(`kill -KILL "-$job" 2>/dev/null`)
	line(`exit "$code"`)
	line("}")
	return b.String()
}

// wslOutput takes the mark off the output of wsl.exe. Until that comes, everything is of
// wsl.exe itself, such as why the distro doesn't start, and not for the agent.
type wslOutput struct {
	mark    string
	started func()
	output  Output

	mu      sync.Mutex
	first   []byte
	said    byte
	waiting [][]byte // of stderr, which may overtake the mark
}

func (w *wslOutput) add(stream shellv1.OutputStream, data []byte) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.said == wslStarted {
		return w.output(stream, data)
	}
	if stream == shellv1.Stderr {
		if len(w.waiting) < 16 {
			w.waiting = append(w.waiting, bytes.Clone(data))
		}
		return nil
	}
	if w.said != 0 || len(w.first) > 64<<10 {
		return nil
	}
	w.first = append(w.first, data...)
	_, rest, found := bytes.Cut(w.first, []byte(w.mark))
	if !found || len(rest) == 0 {
		return nil
	}
	w.said, w.first = rest[0], nil
	if w.said != wslStarted {
		return nil
	}
	w.started()
	for _, early := range w.waiting {
		_ = w.output(shellv1.Stderr, early)
	}
	w.waiting = nil
	if len(rest) > 1 {
		return w.output(shellv1.Stdout, rest[1:])
	}
	return nil
}

// refusal is why the command never started, or nil.
func (w *wslOutput) refusal() *Error {
	w.mu.Lock()
	defer w.mu.Unlock()
	switch w.said {
	case wslStarted:
		return nil
	case wslGuarded:
		return refuse(shellv1.CodeIsolationDenied, "the command can't be isolated as the user chose")
	case wslNoCwd:
		return refuse(shellv1.CodeExecFailed, "the shell couldn't be started there")
	}
	e := refuse(shellv1.CodeExecFailed, "the shell couldn't be started")
	e.noShell = true
	return e
}

// wslDistros reads the output of wsl.exe --list --quiet, which is UTF-16 or UTF-8.
func wslDistros(out []byte) []string {
	text := string(out)
	if bytes.IndexByte(out, 0) >= 0 {
		units := make([]uint16, 0, len(out)/2)
		for i := 0; i+1 < len(out); i += 2 {
			units = append(units, uint16(out[i])|uint16(out[i+1])<<8)
		}
		text = string(utf16.Decode(units))
	}
	var all []string
	for name := range strings.Lines(strings.TrimPrefix(text, "\ufeff")) {
		if name = strings.TrimSpace(name); name != "" {
			all = append(all, name)
		}
	}
	slices.Sort(all)
	return slices.Compact(all)
}
