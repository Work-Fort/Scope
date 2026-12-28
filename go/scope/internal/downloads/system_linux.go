// SPDX-License-Identifier: Apache-2.0

package downloads

import (
	"context"
	"log/slog"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/godbus/dbus/v5"
)

// downloadDir is the folder set in the desktop's user-dirs.dirs, else ~/Downloads.
func downloadDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	config := os.Getenv("XDG_CONFIG_HOME")
	if !filepath.IsAbs(config) {
		config = filepath.Join(home, ".config")
	}
	text, _ := os.ReadFile(filepath.Join(config, "user-dirs.dirs"))
	if dir := userDownloadDir(string(text), home); dir != "" {
		return dir, nil
	}
	return filepath.Join(home, "Downloads"), nil
}

// userDownloadDir reads XDG_DOWNLOAD_DIR="$HOME/..." or "/...".
func userDownloadDir(text, home string) (dir string) {
	for line := range strings.Lines(text) {
		k, v, _ := strings.Cut(strings.TrimSpace(line), "=")
		v = strings.TrimSpace(v)
		if strings.TrimSpace(k) != "XDG_DOWNLOAD_DIR" || len(v) < 2 || v[0] != '"' || v[len(v)-1] != '"' {
			continue
		}
		v = v[1 : len(v)-1]
		rest, inHome := strings.CutPrefix(v, "$HOME")
		if inHome && (rest == "" || rest[0] == '/') {
			v = home + rest
		} else if !strings.HasPrefix(v, "/") {
			continue
		}
		var b strings.Builder
		for i := 0; i < len(v); i++ {
			if v[i] == '\\' && i+1 < len(v) {
				i++
			}
			b.WriteByte(v[i])
		}
		dir = filepath.Clean(b.String())
	}
	return dir
}

// reveal asks the file manager to select the file, else opens the folder.
func reveal(ctx context.Context, path string) error {
	if showItem(ctx, path) == nil {
		return nil
	}
	cmd := exec.Command("xdg-open", filepath.Dir(path))
	if err := cmd.Start(); err != nil {
		return err
	}
	go cmd.Wait() // may last as long as the file manager
	return nil
}

func showItem(ctx context.Context, path string) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	conn, err := dbus.ConnectSessionBus(dbus.WithContext(ctx))
	if err != nil {
		return err
	}
	defer conn.Close()
	uri := url.URL{Scheme: "file", Path: path}
	return conn.Object("org.freedesktop.FileManager1", "/org/freedesktop/FileManager1").
		CallWithContext(ctx, "org.freedesktop.FileManager1.ShowItems", 0, []string{uri.String()}, "").Err
}

// systemTaskbar shows the progress on the launcher entry of KDE's task manager,
// GNOME's docks and others (com.canonical.Unity.LauncherEntry). D-Bus runs on a
// goroutine of its own and never holds up a download.
func systemTaskbar() (show func(Taskbar), stop func()) {
	latest := make(chan Taskbar, 1)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		var conn *dbus.Conn
		for {
			var t Taskbar
			select {
			case <-ctx.Done():
				if conn != nil {
					conn.Emit(launcherPath, launcherSignal, launcherURI, launcherProperties(Taskbar{}))
					conn.Close()
				}
				return
			case t = <-latest:
			}
			if conn == nil {
				c, err := dbus.ConnectSessionBus()
				if err != nil {
					slog.Info("no launcher progress without D-Bus")
					return
				}
				conn = c
			}
			if err := conn.Emit(launcherPath, launcherSignal, launcherURI, launcherProperties(t)); err != nil {
				slog.Info("launcher progress", "error", err)
			}
		}
	}()
	show = func(t Taskbar) {
		// Calls come one at a time: only the newest matters.
		select {
		case <-latest:
		default:
		}
		latest <- t
	}
	return show, func() { cancel(); <-done }
}

const (
	launcherURI    = "application://workfort.desktop"
	launcherPath   = dbus.ObjectPath("/com/workfort/app")
	launcherSignal = "com.canonical.Unity.LauncherEntry.Update"
)

func launcherProperties(t Taskbar) map[string]dbus.Variant {
	return map[string]dbus.Variant{
		"progress":         dbus.MakeVariant(float64(t.Percent) / 100),
		"progress-visible": dbus.MakeVariant(t.Visible),
	}
}
