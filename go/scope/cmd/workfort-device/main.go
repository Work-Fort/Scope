// SPDX-License-Identifier: Apache-2.0

//go:build linux

// Command workfort-device is for a computer that a Fort manages. An admin enrolls the
// computer with it, and it is the service that then does what the Fort asks for. Only the
// Fort ends that, so there is no command for it.
package main

import (
	"context"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"

	"github.com/Work-Fort/Scope/go/scope/internal/deviced"
	"github.com/Work-Fort/Scope/go/scope/internal/deviceipc"
)

// version is set by the packages' build.
var version = "dev"

const usage = `Usage: workfort-device enroll [FORT]

  enroll [FORT]  let a Fort manage this computer. FORT is its address, such as
                 home.example. An admin of the Fort has the code that it asks for.
  serve          run the service (systemd does this)
  --version      print the version`

func main() {
	log.SetFlags(0)
	deviced.Version = version
	// Who started it may be gone before it ends, and that must not stop it halfway.
	signal.Ignore(syscall.SIGPIPE)
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	os.Exit(run(ctx, os.Args[1:], os.Geteuid() == 0, deviced.Terminal{In: os.Stdin, Out: os.Stdout, Color: colors()}, deviced.NewEnroller))
}

// colors: somebody reads this in a terminal that can show them.
func colors() bool {
	_, err := unix.IoctlGetTermios(int(os.Stdout.Fd()), unix.TCGETS)
	return err == nil && os.Getenv("NO_COLOR") == "" && os.Getenv("TERM") != "dumb"
}

func run(ctx context.Context, args []string, root bool, t deviced.Terminal, enroller func() *deviced.Enroller) int {
	action := ""
	if len(args) > 0 {
		action = args[0]
	}
	switch {
	case action == "--version" && len(args) == 1:
		t.Say("workfort-device %s", version)
		return 0
	case (action == "--help" || action == "-h") && len(args) == 1:
		t.Say("%s", usage)
		return 0
	case action == "enroll" && len(args) <= 2 && (len(args) < 2 || !strings.HasPrefix(args[1], "-")):
	case (action == "serve" || action == deviceipc.EnrollAction) && len(args) == 1:
	default:
		t.Say("%s", usage)
		return 2
	}
	if !root {
		t.Say("Please run this with sudo.")
		return 1
	}
	switch action {
	case "serve":
		if err := deviced.Serve(ctx, deviced.Listen); err != nil {
			log.Print(err)
			return 1
		}
		return 0
	case "enroll":
		host := ""
		if len(args) == 2 {
			host = args[1]
		}
		return deviced.EnrollInTerminal(ctx, enroller(), t, host)
	}
	return deviced.EnrollFromDesktop(ctx, enroller(), t)
}
