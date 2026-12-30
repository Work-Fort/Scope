// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"io"
	"log/slog"
	"os"
	"os/signal"
	"syscall"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop"
	"github.com/Work-Fort/Scope/go/scope/internal/nativemessaging"
)

// The browser starts this program for the extension (PROTOCOL.md). That process shows
// nothing and knows nothing: it joins the browser to the WorkFort that runs.

// extensionID is the extension that may start this program, set by the release build
// (-ldflags "-X main.extensionID=…"). Without one, -install-browser-host names it.
var extensionID = ""

// browserChannel is the instance's channel for the browsers' hosts.
const browserChannel = "browser"

// nativeHost serves the browser on stdin and stdout, and logs to stderr, which the
// browser keeps in its own log. Exit after it. config is the folder of the settings.
func nativeHost(config string) {
	signal.Ignore(syscall.SIGPIPE) // a browser that is gone is an error, not a crash
	if err := relayBrowser(desktop.InstanceDir(config), os.Stdin, os.Stdout); err != nil {
		slog.Warn("the browser's connection ended", "error", err)
	}
}

// relayBrowser writes nothing when no WorkFort runs: without a hello the extension says
// so.
func relayBrowser(dir string, in io.Reader, out io.Writer) error {
	conn, err := desktop.Dial(dir, browserChannel)
	if err != nil {
		return err
	}
	return nativemessaging.Relay(in, out, conn)
}

// registerHost lets the extension start this program, or without an ID no extension.
func registerHost(extension string) error {
	i, err := nativemessaging.NewInstaller()
	if err != nil {
		return err
	}
	if extension == "" {
		return i.Uninstall()
	}
	program, err := os.Executable()
	if err != nil {
		return err
	}
	return i.Install(program, extension)
}

// registerExtension is at every start, as the program may have moved.
func registerExtension() {
	if extensionID == "" || !hasDeviceBridge {
		return
	}
	if err := registerHost(extensionID); err != nil {
		slog.Warn("not registered with every browser", "error", err)
	}
}
