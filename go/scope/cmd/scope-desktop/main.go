// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

// Command scope-desktop is the WorkFort application's desktop window on the Go
// core. It doesn't ship yet: see docs/plans/go-ga-parity-checklist.md.
package main

import (
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop"
	"github.com/Work-Fort/Scope/go/scope/internal/desktop/tauri"
	"github.com/Work-Fort/Scope/go/scope/internal/desktop/update"
	"github.com/Work-Fort/Scope/go/scope/internal/webdist"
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
	web := flag.String("web", "", "a folder with the shell's build (web/shell/dist), instead of the one in the program")
	about := flag.Bool("version", false, "print the version and end")
	flag.StringVar(&at.database, "db", "", "the database: a file, as in config.yaml (default: scope.db in the data folder)")
	flag.StringVar(&at.config, "config-dir", at.config, "the folder of the settings, shared with the Tauri app")
	flag.StringVar(&at.data, "data-dir", at.data, "the folder of the data, shared with the Tauri app")
	flag.Bool("background", false, "start in the tray, without a window")
	flag.Bool("show", false, "with -background: show the window all the same")
	data := at.data
	flag.Parse()
	if *about {
		fmt.Println(describe())
		return
	}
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

// describe is what -version prints. Packaging checks it.
func describe() string {
	updates, shell := "updated by its package manager or store", "no shell"
	if update.SelfUpdate {
		updates = "direct download"
	}
	if webdist.FS() != nil {
		shell = "with the shell"
	}
	return fmt.Sprintf("WorkFort %s (%s, %s)", version, updates, shell)
}

// shellFiles are those of folder, or without one those in the program.
func shellFiles(folder string) (fs.FS, error) {
	files := webdist.FS()
	if folder != "" {
		files = os.DirFS(folder)
	}
	if files == nil {
		return nil, errors.New("this program was built without the shell: -web is required")
	}
	_, err := fs.Stat(files, "index.html")
	return files, err
}

func run(folder string, at places, launch *update.Launch) error {
	web, err := shellFiles(folder)
	if err != nil {
		return err
	}
	for _, dir := range []string{at.config, at.data} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
	}
	a := &app{at: at, web: web}
	// A second start hands its arguments to this one and ends.
	instance, err := desktop.Acquire(desktop.InstanceDir(at.config), os.Args[1:], a.secondInstance)
	if errors.Is(err, desktop.ErrRunning) {
		return nil
	}
	if err != nil {
		return err
	}
	leave := instance.Close // the restarted program needs the place
	// With other folders this is somebody's trial beside the installed app.
	if at.config == systemPlaces().config {
		release, err := tauri.Claim(a.secondInstance)
		if errors.Is(err, tauri.ErrRunning) {
			instance.Close()
			return nil
		}
		if err != nil {
			slog.Warn("a Tauri WorkFort could start beside this one", "error", err)
		} else {
			leave = func() { release(); instance.Close() }
		}
	}
	if l, err := desktop.OpenLog(at.logs); err != nil {
		slog.Warn("no log file", "error", err)
	} else {
		defer l.Close()
		slog.SetDefault(l.Logger())
		a.logFile = l.Path()
	}
	if err := a.start(launch); err != nil {
		leave()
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
	leave()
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
