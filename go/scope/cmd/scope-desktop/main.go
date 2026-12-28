// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

// Command scope-desktop is the WorkFort application's desktop window on the Go
// core. It doesn't ship yet: see docs/plans/go-desktop-host-lockdown.md.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"log/slog"
	"os"
	"runtime"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/clock"
	"github.com/Work-Fort/Scope/go/scope/internal/native"
	"github.com/Work-Fort/Scope/go/scope/internal/webview"
)

// The main thread is the windows'.
func init() { runtime.LockOSThread() }

// commands of this app, besides those of internal/host. None may approve, sign or
// return a secret.
var commands = []string{"get_host_time_zone"}

func answer(_ context.Context, command string, _ json.RawMessage) (any, error) {
	if command == "get_host_time_zone" {
		return clock.ReadZone(), nil
	}
	return nil, errors.New("unknown command")
}

// clockCheck is how often a change of the system's clock format is looked for.
const clockCheck = 5 * time.Minute

func main() {
	web := flag.String("web", "", "the shell's build (web/shell/dist)")
	database := flag.String("db", "", "the database: a file, as in config.yaml")
	flag.Parse()
	if err := run(*web, *database); err != nil {
		slog.Error("WorkFort can't start", "error", err)
		os.Exit(1)
	}
}

func run(web, database string) error {
	if web == "" || database == "" {
		return errors.New("-web and -db are required")
	}
	if _, err := os.Stat(web + "/index.html"); err != nil {
		return err
	}
	var window *webview.Window
	h, err := native.Start(context.Background(), native.Options{
		Web: os.DirFS(web), Database: database, OpenURL: webview.Browse, Commands: commands, Native: answer,
		SignedIn: func(fort string, err error) {
			detail := map[string]string{"fort": fort}
			if err != nil {
				detail["error"] = err.Error()
			}
			webview.Do(func() { // where window is written
				if window != nil {
					window.Send("workfort:signed-in", detail)
				}
			})
		},
	})
	if err != nil {
		return err
	}
	defer h.Close()

	cycle := clock.HourCycle()
	var failed error
	err = webview.Run(func() {
		window, failed = webview.Open(webview.Options{Title: "WorkFort", Page: h.Bootstrap(), HourCycle: cycle,
			External: func(url string) {
				if err := webview.Browse(url); err != nil {
					slog.Warn("no browser", "error", err)
				}
			},
			Closed: webview.Quit,
		})
		if failed != nil {
			webview.Quit()
			return
		}
		go watchClock(window, cycle)
	})
	return errors.Join(err, failed)
}

func watchClock(window *webview.Window, last string) {
	for range time.Tick(clockCheck) {
		if now := clock.HourCycle(); now != "" && now != last {
			last = now
			window.Send("workfort:hour-cycle", map[string]any{"hourCycle": now, "is24Hour": now == "h23"})
		}
	}
}
