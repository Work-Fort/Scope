// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin)

package main

import (
	"context"
	"os/signal"
	"syscall"

	"github.com/Work-Fort/Scope/go/scope/internal/shellbridge"
)

func shellPlatform(env func() []string, program string) shellbridge.Platform {
	return shellbridge.NewPlatform(shellIdentity{}, env, program)
}

func installShellHelper([]string) error { return shellbridge.InstallHelper(shellIdentity{}) }

// serveShellHelper runs until the system ends it.
func serveShellHelper() error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	return shellbridge.ServeHelper(ctx, shellIdentity{})
}
