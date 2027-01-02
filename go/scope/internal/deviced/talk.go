// SPDX-License-Identifier: Apache-2.0

//go:build linux

package deviced

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/deviceipc"
)

// Terminal is where the program reads and writes.
type Terminal struct {
	In    io.Reader
	Out   io.Writer
	Color bool
}

// Say writes a line.
func (t Terminal) Say(format string, a ...any) { fmt.Fprintf(t.Out, format+"\n", a...) }

// EnrollInTerminal talks with a person. The code comes from standard input: an argument would be in
// the shell's history, and everybody here could read it.
func EnrollInTerminal(ctx context.Context, n *Enroller, t Terminal, host string) int {
	const managed = "This computer is already managed by %s. Only %[1]s can release it."
	if fort, err := n.Managed(); err == nil && fort != "" {
		t.Say(managed, fort)
		return 1
	}
	in := bufio.NewReader(t.In)
	ask := func(question string) string {
		fmt.Fprint(t.Out, question)
		line, err := in.ReadString('\n')
		if err != nil {
			t.Say("")
		}
		return strings.TrimSpace(line)
	}
	if host == "" {
		host = ask("Fort: ")
	}
	code := ask("Code: ")
	n.Ask = func(fort string) bool {
		t.Say("\n%s gets full control of this computer until it releases it.", fort)
		a := strings.ToLower(ask("Enroll? [y/N] "))
		return ctx.Err() == nil && (a == "y" || a == "yes")
	}
	n.Checking = func(string) { t.Say("Checking…") }
	fort, err := n.Enroll(ctx, deviceipc.EnrollRequest{Host: host, Code: code})
	var by ManagedError
	switch {
	case err == nil:
		done := "Enrolled."
		if t.Color {
			done = "\x1b[32m" + done + "\x1b[0m"
		}
		t.Say("\n%s %s manages this computer now.", done, fort)
		return 0
	case errors.As(err, &by):
		t.Say(managed, by.Fort)
	case errors.Is(err, ErrDeclined):
		t.Say("Not enrolled.")
	case errors.Is(err, ErrBadCode):
		t.Say("This code doesn't work. Check it, or ask for a new one.")
	case errors.Is(err, ErrChecking):
		// It said so. The service goes on with that.
	case errors.Is(err, ErrUnreachable):
		t.Say("Can't connect to %s.", printable(host))
		log.Print(err)
	default:
		t.Say("That did not work. Try again.")
		log.Print(err)
	}
	return 1
}

// printable is what was typed, without what changes a terminal.
func printable(s string) string {
	return strings.Map(func(c rune) rune {
		if c < ' ' || c >= 0x7f && c < 0xa0 {
			return -1
		}
		return c
	}, s)
}

// EnrollFromDesktop is the one action that pkexec starts for the app, after an admin's password.
// The person has agreed in the app's protected window.
func EnrollFromDesktop(ctx context.Context, n *Enroller, t Terminal) int {
	say := func(o deviceipc.Outcome, fort string) {
		_ = json.NewEncoder(t.Out).Encode(deviceipc.EnrollAnswer{Outcome: o, FortName: fort})
	}
	b, err := io.ReadAll(io.LimitReader(t.In, deviceipc.MaxRequest+1))
	var req deviceipc.EnrollRequest
	if err == nil {
		d := json.NewDecoder(bytes.NewReader(b))
		d.DisallowUnknownFields()
		if err = d.Decode(&req); err == nil && (d.More() || len(b) > deviceipc.MaxRequest) {
			err = errors.New("there is more than one request")
		}
	}
	if err != nil {
		log.Print(err)
		say(deviceipc.Failed, "")
		return 1
	}
	n.Checking = func(fort string) { say(deviceipc.Checking, fort) }
	n.Patience = 2 * time.Minute
	fort, err := n.Enroll(ctx, req)
	var by ManagedError
	switch {
	case err == nil:
		say(deviceipc.Enrolled, fort)
		return 0
	case errors.As(err, &by):
		say(deviceipc.Managed, by.Fort)
	case errors.Is(err, ErrBadCode):
		say(deviceipc.BadCode, "")
	case errors.Is(err, ErrChecking):
		say(deviceipc.Checking, fort)
	case errors.Is(err, ErrUnreachable):
		say(deviceipc.Unreachable, "")
	default:
		say(deviceipc.Failed, "")
	}
	log.Print(err)
	return 1
}
