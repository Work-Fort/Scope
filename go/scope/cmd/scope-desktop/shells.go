// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/devicebridge"
	"github.com/Work-Fort/Scope/go/scope/internal/local/apps"
	"github.com/Work-Fort/Scope/go/scope/internal/shellbridge"
)

// shells are this computer's shells as the device bridge needs them: each stream is a
// session of workfort.scope.v1, and its commands run as the account that the user chose.
type shells struct {
	manager *shellbridge.Manager
	// lessee names who has a device, for the log.
	lessee func(localID string) string
}

// shellGenerationsFile is not that of the browsers: each must only ever grow.
const shellGenerationsFile = "shell-generation"

func newShells(config, data string, lessee func(string) string) *shells {
	// For the command that an admin runs. An AppImage is mounted elsewhere each time.
	program := os.Getenv("APPIMAGE")
	if program == "" {
		program, _ = os.Executable()
	}
	env := func() []string { return apps.PlainEnv(os.Environ()) }
	return shellsOf(shellPlatform(env, program), config, data, lessee)
}

func shellsOf(p shellbridge.Platform, config, data string, lessee func(string) string) *shells {
	g := &generations{path: filepath.Join(data, shellGenerationsFile)}
	return &shells{shellbridge.NewManager(p, config, g.next, slog.Default()), lessee}
}

func (s *shells) SetAccount(account string) { s.manager.SetAccount(shellbridge.Account(account)) }

func (s *shells) State() devicebridge.ShellState {
	now := s.manager.State()
	out := devicebridge.ShellState{Default: string(now.Default()), Allowed: []string{}, Separate: now.Helper, Approver: "unknown",
		InstallCommand: s.manager.InstallCommand(), Windows: runtime.GOOS == "windows"}
	for _, a := range []shellbridge.Account{shellbridge.Separate, shellbridge.OwnUnlessApprover, shellbridge.Own} {
		if now.Allows(a) {
			out.Allowed = append(out.Allowed, string(a))
		}
	}
	switch now.Approval {
	case shellbridge.CanApprove:
		out.Approver = "yes"
	case shellbridge.CannotApprove:
		out.Approver = "no"
	}
	return out
}

func (s *shells) Check(ctx context.Context) devicebridge.ShellState {
	s.manager.Refresh(ctx)
	return s.State()
}

func (s *shells) List() ([]devicebridge.LocalDevice, error) {
	list, err := s.manager.List(context.Background())
	if err != nil {
		return nil, err
	}
	out := make([]devicebridge.LocalDevice, 0, len(list))
	for _, x := range list {
		if len(x.Label) > maxLabel {
			continue // Nexus would refuse the whole list
		}
		out = append(out, devicebridge.LocalDevice{LocalID: devicebridge.ShellLocalID(x.Dialect), Kind: devicebridge.ShellKind,
			Serial: x.Serial, Label: x.Label, Problem: string(x.Problem)})
	}
	return out, nil
}

func (s *shells) Open(_ context.Context, localID string) (devicebridge.Link, error) {
	dialect := strings.TrimPrefix(localID, devicebridge.ShellLocalID(""))
	return newStreamLink(func(ctx context.Context, conn io.ReadWriteCloser) error {
		return s.manager.Serve(ctx, conn, dialect, s.lessee(localID))
	}, func(err error) devicebridge.LinkEvent {
		var told *shellbridge.Error // the agent has got it
		if err == nil || errors.As(err, &told) {
			return devicebridge.LinkEvent{Closed: devicebridge.EOF}
		}
		return devicebridge.LinkEvent{Closed: devicebridge.Failed, Error: err.Error()}
	}), nil
}

// HeldByOther: only the device bridge opens these.
func (s *shells) HeldByOther(string) (by devicebridge.Holder, held, known bool) {
	return by, false, false
}

// shellHelper is the first argument for the separate account of agents' commands.
const shellHelper = "shell-helper"

func runShellHelper(args []string) error {
	if len(args) > 0 {
		switch args[0] {
		case "install":
			if err := installShellHelper(args[1:]); err != nil {
				return err
			}
			fmt.Printf("The account %s is ready.\n", shellbridge.HelperUser)
			return nil
		case "uninstall":
			return shellbridge.UninstallHelper()
		case "serve":
			return serveShellHelper()
		}
	}
	return errors.New("use install, uninstall or serve")
}
