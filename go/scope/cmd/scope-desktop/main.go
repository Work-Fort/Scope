// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

// Command scope-desktop is the WorkFort application's desktop window on the Go
// core. It doesn't ship yet: see docs/plans/go-desktop-native.md.
package main

import (
	"errors"
	"flag"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop"
	"github.com/Work-Fort/Scope/go/scope/internal/desktop/update"
	"github.com/Work-Fort/Scope/go/scope/internal/webview"
)

// version is set by the release build (-ldflags "-X main.version=…"). "dev" never
// sees an update.
var version = "dev"

// The main thread is the windows'.
func init() { runtime.LockOSThread() }

func main() {
	// First: the environment as WorkFort got it, for a restart after an update.
	launch := update.Record(version == "dev")
	at := systemPlaces()
	web := flag.String("web", "", "the shell's build (web/shell/dist)")
	flag.StringVar(&at.database, "db", "", "the database: a file, as in config.yaml (default: scope.db in the data folder)")
	flag.StringVar(&at.config, "config-dir", at.config, "the folder of the settings, shared with the Tauri app")
	flag.StringVar(&at.data, "data-dir", at.data, "the folder of the data, shared with the Tauri app")
	flag.Bool("background", false, "start in the tray, without a window")
	flag.Bool("show", false, "with -background: show the window all the same")
	data := at.data
	flag.Parse()
	if at.data != data {
		at.logs = filepath.Join(at.data, "logs")
	}
	if at.database == "" {
		at.database = filepath.Join(at.data, "scope.db")
	}
	if err := run(*web, at, launch); err != nil {
		slog.Error("WorkFort can't start", "error", err)
		os.Exit(1)
	}
}

func run(web string, at places, launch *update.Launch) error {
	if web == "" {
		return errors.New("-web is required")
	}
	if _, err := os.Stat(filepath.Join(web, "index.html")); err != nil {
		return err
	}
	for _, dir := range []string{at.config, at.data} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	a := &app{at: at, web: os.DirFS(web)}
	// A second start hands its arguments to this one and ends.
	instance, err := desktop.Acquire(desktop.InstanceDir(at.config), os.Args[1:], a.secondInstance)
	if errors.Is(err, desktop.ErrRunning) {
		return nil
	}
	if err != nil {
		return err
	}
	if l, err := desktop.OpenLog(at.logs); err != nil {
		slog.Warn("no log file", "error", err)
	} else {
		defer l.Close()
		slog.SetDefault(l.Logger())
		a.logFile = l.Path()
	}
	if err := a.start(launch); err != nil {
		instance.Close()
		return err
	}
	webview.Reopened = func() { go a.desk.ShowMain() }
	webview.QuitAsked = webview.Quit
	var failed error
	err = webview.Run(func() {
		if failed = a.open(); failed != nil {
			webview.Quit()
		}
	})
	a.stop()
	instance.Close() // the restarted program needs its place
	if err = errors.Join(err, failed); err != nil {
		return err
	}
	if a.updates.Restarting() {
		return a.updates.Relaunch()
	}
	return nil
}

// places are the folders of the Tauri app, which Tauri names after its identifier.
type places struct{ config, data, logs, database string }

const identifier = "com.workfort.app"

func systemPlaces() places {
	home, _ := os.UserHomeDir()
	config, _ := os.UserConfigDir() // also what Tauri takes, on all three
	config = filepath.Join(config, identifier)
	switch runtime.GOOS {
	case "darwin":
		return places{config: config, data: config, logs: filepath.Join(home, "Library", "Logs", identifier)}
	case "windows":
		local, _ := os.UserCacheDir() // %LocalAppData%
		return places{config: config, data: config, logs: filepath.Join(local, identifier, "logs")}
	}
	data := os.Getenv("XDG_DATA_HOME")
	if !filepath.IsAbs(data) {
		data = filepath.Join(home, ".local", "share")
	}
	data = filepath.Join(data, identifier)
	return places{config: config, data: data, logs: filepath.Join(data, "logs")}
}
