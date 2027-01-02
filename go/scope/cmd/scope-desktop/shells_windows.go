// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package main

import (
	"github.com/Work-Fort/Scope/go/scope/internal/shellbridge"
)

func shellPlatform(env func() []string, program string) shellbridge.Platform {
	return shellbridge.NewPlatform(env, program)
}

func installShellHelper(args []string) error { return shellbridge.InstallHelper(args) }

// serveShellHelper runs until the system ends the service.
func serveShellHelper() error { return shellbridge.ServeHelper() }
