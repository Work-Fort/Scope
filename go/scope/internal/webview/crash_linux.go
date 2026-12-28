// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package webview

import (
	"fmt"
	"log/slog"
	"net"
	"time"
)

// When WebKitGTK's web process ends, the window goes blank and WebKit logs nothing
// (docs/desktop/linux-webkit-caret-crash.md). So the reason goes to the log and the
// journal, and after a crash the page is loaded again in a new process.

// ending is why a web process ended: WebKitWebProcessTerminationReason.
type ending int

const (
	crashed ending = iota
	outOfMemory
	endedByUs
)

func (e ending) String() string {
	switch e {
	case crashed:
		return "crashed"
	case outOfMemory:
		return "exceeded its memory limit"
	case endedByUs:
		return "was ended by the app"
	}
	return "ended for an unknown reason"
}

type recovery int

const (
	leave recovery = iota // it didn't crash
	load
	giveUp // it crashed too often: loading again would only loop
)

const (
	maxReloads   = 3
	reloadWindow = time.Minute
)

// reloads are the times of a window's automatic ones within reloadWindow.
type reloads []time.Time

// after decides about a process that ended at now, and counts the reload.
func (r *reloads) after(e ending, now time.Time) recovery {
	if e != crashed && e != outOfMemory {
		return leave
	}
	for len(*r) > 0 && now.Sub((*r)[0]) >= reloadWindow {
		*r = (*r)[1:]
	}
	if len(*r) >= maxReloads {
		return giveUp
	}
	*r = append(*r, now)
	return load
}

const journalSocket = "/run/systemd/journal/socket"

// journal sends one line, also when WorkFort's own output goes nowhere.
func journal(socket, line string) error {
	conn, err := net.Dial("unixgram", socket)
	if err != nil {
		return err
	}
	defer conn.Close()
	_, err = conn.Write([]byte("PRIORITY=3\nSYSLOG_IDENTIFIER=workfort\nMESSAGE=" + line + "\n"))
	return err
}

func report(line string) {
	slog.Error(line)
	journal(journalSocket, line) // there may be none
}

// processEnded is called on the main thread; webkit is the library's version.
func (w *Window) processEnded(e ending, webkit string) {
	report(fmt.Sprintf("WorkFort web process %s (WebKitGTK %s)", e, webkit))
	switch w.native.reloads.after(e, time.Now()) {
	case load:
		w.do(w.load) // later: WebKit isn't done with the old process
	case giveUp:
		report(fmt.Sprintf("WorkFort window not reloaded: %d automatic reloads within %.0f seconds. Use \"Reload window\" in the tray menu",
			maxReloads, reloadWindow.Seconds()))
	}
}
