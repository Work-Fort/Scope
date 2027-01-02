// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package webview

import (
	"fmt"
	"log/slog"
	"net"
	"net/url"
	"regexp"
	"strings"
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

// loadEvent is WebKit's WebKitLoadEvent.
type loadEvent int

const (
	loadStarted loadEvent = iota
	loadRedirected
	loadCommitted
	loadFinished
)

// pageState is what the log knows of a window's page.
type pageState struct {
	reloads reloads
	again   bool      // it is loaded again after a crash
	failed  bool      // WebKit calls a load that failed finished too
	started time.Time // of the load
	route   string
}

// crashed forgets the load that the crash cut off.
func (p *pageState) crashed() { p.again, p.failed, p.started = false, false, time.Time{} }

// maxSegment is the longest part of a path that goes to the log: a longer one may be a secret.
const maxSegment = 24

var uuid = regexp.MustCompile(`^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$`)

// route is the path of address for the log: without the host, whose name is random, and
// without the query and the fragment, which may have secrets.
func route(address string) string {
	u, err := url.Parse(address)
	if err != nil || u.Opaque != "" {
		return "?"
	}
	parts := strings.Split(u.EscapedPath(), "/")
	for i, p := range parts {
		if len(p) > maxSegment && !uuid.MatchString(p) {
			parts[i] = "..."
		}
	}
	return strings.Join(parts, "/")
}

// movedTo is called on the main thread with each new address of the page.
func (w *Window) movedTo(address string) {
	if address == "" {
		return // after a crash
	}
	if r := route(address); r != w.native.page.route {
		w.native.page.route = r
		slog.Info("WorkFort window shows", "window", w.id, "route", r)
	}
}

// loading is called on the main thread. status is HTTP's, or 0.
func (w *Window) loading(e loadEvent, status int) {
	p := &w.native.page
	switch e {
	case loadStarted:
		p.failed, p.started = false, time.Now()
	case loadFinished:
		if p.failed || p.started.IsZero() {
			return
		}
		took := time.Since(p.started).Round(time.Millisecond)
		if status >= 400 {
			slog.Error("WorkFort window loaded an error", "window", w.id, "status", status, "route", p.route, "after_crash", p.again)
		} else {
			slog.Info("WorkFort window loaded", "window", w.id, "status", status, "took", took, "route", p.route, "after_crash", p.again)
		}
		p.again, p.started = false, time.Time{}
	}
}

// loadFailed leaves out WebKit's own words, which may have the address.
func (w *Window) loadFailed(domain string, code int) {
	p := &w.native.page
	p.failed = true
	slog.Error("WorkFort window not loaded", "window", w.id, "domain", domain, "code", code, "route", p.route, "after_crash", p.again)
}

// processEnded is called on the main thread; webkit is the library's version.
func (w *Window) processEnded(e ending, webkit string) {
	report(fmt.Sprintf("WorkFort web process %s (WebKitGTK %s)", e, webkit))
	p := &w.native.page
	p.crashed()
	w.settle()
	switch p.reloads.after(e, time.Now()) {
	case load:
		p.again = true
		slog.Info("WorkFort window is loaded again", "window", w.id, "attempt", len(p.reloads), "of", maxReloads, "route", p.route)
		w.do(w.load) // later: WebKit isn't done with the old process
	case giveUp:
		report(fmt.Sprintf("WorkFort window not reloaded: %d automatic reloads within %.0f seconds. Use \"Reload window\" in the tray menu",
			maxReloads, reloadWindow.Seconds()))
	}
}
