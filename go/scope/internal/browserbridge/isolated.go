// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"time"
)

var (
	ErrNoBrowser   = errors.New("no Chrome, Chromium or Brave is installed")
	ErrUnsupported = errors.New("the isolated browser is not available on this system yet")
)

const (
	// closeGrace is how long Chrome may take to end by itself.
	closeGrace = 3 * time.Second

	sessionPrefix = "session-"
	ownerLock     = "owner.lock"
	sweepLock     = "sweep.lock"
)

// Launcher starts browsers that share nothing with the user's own or with each
// other. Chrome is reached over two private pipes; it opens no port.
type Launcher struct {
	// Binary is the browser; the first one that FindBrowser finds by default.
	Binary string
	// Dir has the temporary profiles, and nothing else. By default it is
	// workfort/browser-sessions in the user's cache directory.
	Dir string
	// Headless shows no window, for tests.
	Headless bool
	// Env is the browser's environment; this program's by default.
	Env []string
}

func (l Launcher) dir() (string, error) {
	if l.Dir != "" {
		return filepath.Abs(l.Dir)
	}
	cache, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(cache, "workfort", "browser-sessions"), nil
}

func browserNames() []string {
	switch runtime.GOOS {
	case "darwin":
		var out []string
		home, _ := os.UserHomeDir()
		for _, app := range []string{"Google Chrome", "Chromium", "Brave Browser"} {
			program := filepath.Join("Applications", app+".app", "Contents", "MacOS", app)
			out = append(out, "/"+program)
			if home != "" {
				out = append(out, filepath.Join(home, program))
			}
		}
		return out
	default:
		return []string{"google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "brave-browser", "brave"}
	}
}

// FindBrowser is the installed browser to use.
func FindBrowser() (string, error) {
	for _, name := range browserNames() {
		if p, err := exec.LookPath(name); err == nil && filepath.IsAbs(p) {
			return p, nil
		}
	}
	return "", ErrNoBrowser
}

func (l Launcher) args(profile string) []string {
	args := []string{
		"--user-data-dir=" + profile,
		"--remote-debugging-pipe",
		"--no-first-run",
		"--no-default-browser-check",
		"--disable-sync",
		"--disable-extensions",
		"--disable-component-update",
		"--disable-background-networking",
		// Not the user's keyring: the profile is thrown away.
		"--password-store=basic",
		"--use-mock-keychain",
		// Input must also work while another window covers this one.
		"--disable-backgrounding-occluded-windows",
		"--disable-renderer-backgrounding",
		"--disable-background-timer-throttling",
		// The tab is opened over the pipe, once everything watches it.
		"--no-startup-window",
	}
	if l.Headless {
		args = append(args, "--headless=new")
	}
	return args
}

// Browser is a running browser with its temporary profile.
type Browser struct {
	// Profile is its --user-data-dir. It is deleted when the browser closes.
	Profile string

	transport transport
	exited    chan struct{}
	kill      func()
	cleanup   func() error
	closeOnce sync.Once
	closeErr  error
}

// downloads makes the directory for downloads. It is in the profile, so that it is
// as private, and deleted with it.
func (b *Browser) downloads() (string, error) {
	dir := filepath.Join(b.Profile, "Downloads")
	if err := os.Mkdir(dir, 0o700); err != nil {
		return "", fmt.Errorf("make the download directory: %w", err)
	}
	return dir, nil
}

// Close ends the browser and deletes its profile. Closing the pipe asks Chrome to
// exit; what is left after closeGrace is killed.
func (b *Browser) Close() error {
	b.closeOnce.Do(func() {
		b.transport.Close()
		select {
		case <-b.exited:
		case <-time.After(closeGrace):
		}
		b.kill() // also helpers that outlived the browser
		<-b.exited
		b.closeErr = b.cleanup()
	})
	return b.closeErr
}
