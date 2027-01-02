// SPDX-License-Identifier: Apache-2.0

// scope-shell is how an agent in a VM or job runs commands in a shell of a user's computer
// that is lent to it. It speaks workfort.scope.v1 to the WorkFort application there. Each run
// is one connection with one command, and nothing is ever sent twice.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/shellbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/shellv1"
)

// connectTime is for the connection and the hello.
const connectTime = 30 * time.Second

// The exit codes.
const (
	exitOK = iota
	// exitFailed: the command failed, or didn't run.
	exitFailed
	exitUsage
	// exitLost: no connection, or none any more.
	exitLost
)

// version is set by the release build (-ldflags "-X main.version=…").
var version = "dev"

const usage = `Usage: scope-shell [--endpoint <ip>:<port>] exec [options] -- <command>
       scope-shell [--endpoint <ip>:<port>] exec [options] --command-stdin
       scope-shell [--endpoint <ip>:<port>] info
       scope-shell --version

"exec" runs one command in a shell on a user's computer and passes on its stdout and
stderr. The command is text for that shell, in its dialect: "posix" (/bin/sh on Linux or
macOS), "wsl:<distro>" (/bin/sh in that distro) or "powershell". "info" says which one it
is. Several words after -- are joined with a space, as ssh does; quote them for the other
shell, or use --command-stdin.

  --cwd <folder>      where it runs; the default is the account's home
  --timeout <time>    ends it after that time, such as 90s or 10m; the default is never
  --env <name=value>  a variable, as often as needed
  --command-stdin     reads the command from stdin; other programs can't see it there

It has no terminal and no input. All that it started ends with it, and when this
program ends or loses the connection. Nothing that it changed is undone.

Unless the command ended with exit code 0, the last line on stderr is one JSON object:
"exit_code" of the command, or "signal", "timed_out" or "cancelled"; or "error" with a
code. "effects" is completed, none (it never started) or unknown. After "unknown", look
at the computer before you decide what to do: nothing is ever sent again by itself.

Exit codes: 0 the command ended with 0, 1 it failed or was refused, 2 wrong usage,
3 no connection or lost.

Ctrl-C and SIGTERM cancel the command.

Nexus keeps a list of the devices lent to this machine. Every run reads it again, from
the file in ` + devicesEnv + `, else in ` + adjutantDevicesEnv + `,
else /run/nexus/remote-devices/endpoints.json. --endpoint chooses one shell in it.
Without a shell in it the exit code is 3. With several and no --endpoint it is 2, and
"shells" has the lease_id and endpoint of each. Only a machine without such a list
goes by ` + endpointEnv + `.
`

type failure struct {
	Code        string `json:"code"`
	Message     string `json:"message"`
	NotExecuted bool   `json:"not_executed"`
}

type output struct {
	OK                bool   `json:"ok"`
	SessionGeneration uint64 `json:"session_generation,omitempty"`
	// Dialect is for info, as are Capabilities and MaxCommandBytes.
	Dialect         string   `json:"dialect,omitempty"`
	Capabilities    []string `json:"capabilities,omitempty"`
	MaxCommandBytes uint32   `json:"max_command_bytes,omitempty"`

	ExitCode   *int32  `json:"exit_code,omitempty"`
	Signal     string  `json:"signal,omitempty"`
	TimedOut   bool    `json:"timed_out,omitempty"`
	Cancelled  bool    `json:"cancelled,omitempty"`
	DurationMs *uint64 `json:"duration_ms,omitempty"`
	Effects    string  `json:"effects,omitempty"`
	// Shells are those to choose from.
	Shells []lentShell `json:"shells,omitempty"`
	Error  *failure    `json:"error,omitempty"`
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	os.Exit(run(ctx, os.Args[1:], os.Getenv, os.Stdin, os.Stdout, os.Stderr))
}

// command is one run.
type command struct {
	endpoint string // "": not chosen
	exec     *shellv1.Exec
}

func run(ctx context.Context, args []string, env func(string) string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) == 1 && args[0] == "--version" {
		fmt.Fprintln(stdout, "scope-shell", version)
		return exitOK
	}
	c, err := parse(args, stdin)
	if errors.Is(err, flag.ErrHelp) {
		fmt.Fprint(stdout, usage)
		return exitOK
	}
	out := output{}
	code := exitUsage
	if err != nil {
		out.Error = &failure{"USAGE", err.Error(), true}
	} else {
		var endpoint string
		if endpoint, code = find(c.endpoint, env, &out); code == exitOK {
			code = c.perform(ctx, endpoint, &out, stdout, stderr)
		}
	}
	out.OK = code == exitOK
	report := stderr
	if c != nil && c.exec == nil {
		report = stdout
	} else if out.OK {
		return code // the output of the command is all there is
	} else if out.Error != nil {
		out.Effects = "unknown"
		if out.Error.NotExecuted {
			out.Effects = "none"
		}
	}
	e := json.NewEncoder(report)
	e.SetEscapeHTML(false)
	if err := e.Encode(out); err != nil {
		fmt.Fprintln(stderr, "scope-shell:", err)
		return max(code, exitFailed)
	}
	return code
}

// variables are the --env options.
type variables map[string]string

func (v variables) String() string { return "" }
func (v variables) Set(s string) error {
	name, value, ok := strings.Cut(s, "=")
	if !ok || name == "" {
		return errors.New("it must be <name>=<value>")
	}
	v[name] = value
	return nil
}

func flags(name string) *flag.FlagSet {
	f := flag.NewFlagSet(name, flag.ContinueOnError)
	f.SetOutput(io.Discard)
	return f
}

func parse(args []string, stdin io.Reader) (*command, error) {
	c := &command{}
	global := flags("scope-shell")
	global.StringVar(&c.endpoint, "endpoint", "", "")
	if err := global.Parse(args); err != nil {
		return nil, err
	}
	if global.NArg() == 0 {
		return nil, errors.New("a command is missing; see --help")
	}
	name, rest := global.Arg(0), global.Args()[1:]
	f := flags(name)
	f.StringVar(&c.endpoint, "endpoint", c.endpoint, "")
	switch name {
	case "help":
		return nil, flag.ErrHelp
	case "info":
		if err := f.Parse(rest); err != nil {
			return nil, err
		}
		if f.NArg() != 0 {
			return nil, fmt.Errorf("unexpected argument %q", f.Arg(0))
		}
	case "exec":
		c.exec = &shellv1.Exec{}
		more := variables{}
		f.StringVar(&c.exec.Cwd, "cwd", "", "")
		f.Var(more, "env", "")
		timeout := f.Duration("timeout", 0, "")
		fromStdin := f.Bool("command-stdin", false, "")
		// The command starts after --, so that no option of it is taken for one of ours.
		options, words, dashes := cutAtDashes(rest)
		if err := f.Parse(options); err != nil {
			return nil, err
		}
		switch {
		case f.NArg() != 0:
			return nil, fmt.Errorf("unexpected argument %q; the command goes after --", f.Arg(0))
		case *fromStdin == dashes:
			return nil, errors.New("exec needs either a command after -- or --command-stdin")
		case *timeout < 0 || isSet(f, "timeout") && *timeout == 0:
			return nil, errors.New("--timeout must be more than 0")
		}
		c.exec.Command = strings.Join(words, " ")
		if *fromStdin {
			b, err := io.ReadAll(io.LimitReader(stdin, shellbridge.MaxRequestBytes+1))
			if err != nil {
				return nil, fmt.Errorf("the command can't be read: %w", err)
			}
			if len(b) > shellbridge.MaxRequestBytes {
				return nil, errors.New("the command is too long")
			}
			c.exec.Command = string(b)
		}
		if strings.TrimSpace(c.exec.Command) == "" {
			return nil, errors.New("the command is empty")
		}
		c.exec.Env = more
		c.exec.TimeoutMs = uint64((*timeout + time.Millisecond - 1) / time.Millisecond)
	default:
		return nil, fmt.Errorf("unknown command %q; see --help", name)
	}
	// An empty --endpoint is a mistake, and no reason to take another shell.
	if isSet(global, "endpoint") || isSet(f, "endpoint") {
		if _, err := netip.ParseAddrPort(c.endpoint); err != nil {
			return nil, errors.New("the endpoint must be <ip>:<port>")
		}
	}
	return c, nil
}

func cutAtDashes(args []string) (before, after []string, found bool) {
	for i, a := range args {
		if a == "--" {
			return args[:i], args[i+1:], true
		}
	}
	return args, nil, false
}

func isSet(f *flag.FlagSet, name string) (set bool) {
	f.Visit(func(g *flag.Flag) { set = set || g.Name == name })
	return set
}

func (c *command) perform(ctx context.Context, endpoint string, out *output, stdout, stderr io.Writer) (code int) {
	dialing, cancel := context.WithTimeout(ctx, connectTime)
	defer cancel()
	conn, err := new(net.Dialer).DialContext(dialing, "tcp", endpoint)
	if err != nil {
		out.Error = &failure{"NOT_CONNECTED", err.Error(), true}
		return exitLost
	}
	defer conn.Close()
	stop := context.AfterFunc(dialing, func() { conn.Close() })
	client, err := shellbridge.Connect(conn)
	if !stop() || err != nil {
		if err == nil {
			err = dialing.Err()
		}
		out.Error = &failure{"NOT_CONNECTED", err.Error(), true}
		return exitLost
	}
	out.SessionGeneration = client.Hello.GetSessionGeneration()
	if c.exec == nil {
		out.Dialect, out.MaxCommandBytes = client.Hello.GetDialect(), client.Limits.Command
		for _, x := range client.Hello.GetCapabilities().GetCapabilities() {
			out.Capabilities = append(out.Capabilities, strings.TrimPrefix(x.String(), "SHELL_CAPABILITY_"))
		}
		return exitOK
	}
	if n := len(c.exec.GetCommand()); uint64(n) > uint64(client.Limits.Command) {
		out.Error = &failure{"USAGE", fmt.Sprintf("the command has %d bytes, and this shell takes %d", n, client.Limits.Command), true}
		return exitUsage
	}
	var writing error
	inLine := false
	r, err := client.Exec(ctx, c.exec, func(stream shellv1.OutputStream, data []byte) error {
		to := stdout
		if stream == shellv1.Stderr {
			to, inLine = stderr, data[len(data)-1] != '\n'
		}
		_, writing = to.Write(data)
		return writing
	})
	defer func() {
		if inLine && code != exitOK {
			fmt.Fprintln(stderr) // the report has a line of its own
		}
	}()
	switch {
	case writing != nil:
		out.Error = &failure{"OUTPUT_FAILED", "the command was ended, as its output can't be written here: " + writing.Error(), false}
		return exitFailed
	case errors.Is(err, shellbridge.ErrFrameTooLarge):
		out.Error = &failure{"USAGE", "the command, its variables and its folder are too long together", true}
		return exitUsage
	case err != nil:
		out.Error = &failure{"CONNECTION_LOST", err.Error(), false}
		return exitLost
	}
	if x := r.GetExecResult(); x != nil {
		ms := x.GetDurationMs()
		out.ExitCode, out.Signal, out.TimedOut, out.Cancelled, out.DurationMs, out.Effects = x.ExitCode, x.GetSignal(), x.GetTimedOut(), x.GetCancelled(), &ms, "completed"
		if x.ExitCode != nil && x.GetExitCode() == 0 && !x.GetTimedOut() && !x.GetCancelled() {
			return exitOK
		}
		if x.GetTimedOut() || x.GetCancelled() {
			out.Effects = "unknown" // it was ended somewhere on its way
		}
		return exitFailed
	}
	e := r.GetError()
	if e == nil {
		out.Error = &failure{"CONNECTION_LOST", "the answer is of an unknown kind", false}
		return exitLost
	}
	out.Error = &failure{strings.TrimPrefix(e.GetCode().String(), "SHELL_ERROR_CODE_"), e.GetMessage(), e.GetNotExecuted()}
	return exitFailed
}
