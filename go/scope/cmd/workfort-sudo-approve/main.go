// SPDX-License-Identifier: Apache-2.0

//go:build linux

// Command workfort-sudo-approve asks an admin to approve one command as root.
package main

import (
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/Work-Fort/Scope/go/scope/internal/sudoapprover"
)

func main() {
	// A reader that went away is an error like any other.
	signal.Ignore(syscall.SIGPIPE)
	code, err := sudoapprover.RunClient(os.Args[1:])
	if err != nil {
		fmt.Fprintf(os.Stderr, "workfort-sudo-approve: %v\n", err)
		code = 2
	}
	os.Exit(code)
}
