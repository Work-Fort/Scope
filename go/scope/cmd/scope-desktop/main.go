// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

// Command scope-desktop is the WorkFort application's desktop window on the Go
// core.
package main

import (
	"errors"
	"flag"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop"
	"github.com/Work-Fort/Scope/go/scope/internal/desktop/update"
	"github.com/Work-Fort/Scope/go/scope/internal/nativemessaging"
	"github.com/Work-Fort/Scope/go/scope/internal/webdist"
	"github.com/Work-Fort/Scope/go/scope/internal/webview"
)

// version is set by the release build (-ldflags "-X main.version=…"). "dev" never
// sees an update.
var version = "dev"

// channel is where the user got this program, as its package's build says: aur, dmg, exe or
// tarball (-ldflags "-X main.channel=…"). "": not known.
var channel string

// The main thread is the windows'.
func init() { runtime.LockOSThread() }

func main() {
	// A browser started this for the extension, and nothing else may write to stdout.
	if nativemessaging.StartedByBrowser(os.Args[1:]) {
		nativeHost(systemPlaces().config)
		return
	}
	if len(os.Args) > 1 && os.Args[1] == shellHelper {
		if err := runShellHelper(os.Args[2:]); err != nil {
			fmt.Fprintln(os.Stderr, "workfort "+shellHelper+":", err)
			os.Exit(1)
		}
		return
	}
	// First: the environment as WorkFort got it, for a restart after an update.
	launch := update.Record(version == "dev")
	at := systemPlaces()
	web := flag.String("web", "", "a folder with the shell's build (web/shell/dist), instead of the one in the program")
	about := flag.Bool("version", false, "print the version and end")
	flag.StringVar(&at.database, "db", "", "the database: a file, as in config.yaml (default: scope.db in the data folder)")
	flag.StringVar(&at.config, "config-dir", at.config, "the folder of the settings")
	flag.StringVar(&at.data, "data-dir", at.data, "the folder of the data")
	flag.Bool("background", false, "start in the tray, without a window")
	flag.Bool("show", false, "with -background: show the window all the same")
	host := flag.Bool("native-messaging-host", false, "connect a browser's extension, on stdin and stdout, to the WorkFort that runs")
	register := flag.String("install-browser-host", "", "let the browser extension with this ID start this program, and end")
	unregister := flag.Bool("uninstall-browser-host", false, "undo -install-browser-host, and end")
	data := at.data
	flag.Parse()
	if *about {
		fmt.Println(describe())
		return
	}
	switch {
	case *host:
		nativeHost(at.config)
		return
	case *register != "" || *unregister:
		if err := registerHost(*register); err != nil {
			slog.Error("the browsers' settings were not changed", "error", err)
			os.Exit(1)
		}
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
	a.instance = instance
	if l, err := desktop.OpenLog(at.logs); err != nil {
		slog.Warn("no log file", "error", err)
	} else {
		defer l.Close()
		slog.SetDefault(l.Logger())
		a.log = l
	}
	// Only the WorkFort that runs: a second start must not move its file.
	if last, err := desktop.LogCrashes(at.logs, version); err != nil {
		slog.Warn("a crash may leave no trace", "error", err)
	} else if last != nil {
		slog.Error("WorkFort crashed the last time, or hung at its end", "at", last.Time, "trace", last.Path)
	}
	a.ending = desktop.NewEnding(desktop.EndLimit, a.trace, a.giveUp)
	registerExtension()
	if err := a.start(launch); err != nil {
		instance.Close()
		return err
	}
	webview.Reopened = func() { go a.desk.ShowMain() }
	webview.QuitAsked = a.quit
	var failed error
	err = webview.Run(func() {
		term := make(chan os.Signal, 2)
		signal.Notify(term, syscall.SIGTERM) // until the process ends
		go a.ending.Signals(term, a.quit)
		if failed = a.open(); failed != nil {
			a.quit()
		}
	})
	a.stop()
	a.ending.Phase("instance", instance.Close) // the restarted program needs the place
	a.ending.End()
	if err = errors.Join(err, failed); err != nil {
		return err
	}
	if a.updates.Restarting() {
		return a.updates.Relaunch()
	}
	return nil
}

// places are the folders of the app, named after its identifier. Installed apps have
// their settings and data there, so they stay as they are.
type places struct{ config, data, logs, database string }

const identifier = "com.workfort.app"

func systemPlaces() places {
	home, _ := os.UserHomeDir()
	config, _ := os.UserConfigDir()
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
