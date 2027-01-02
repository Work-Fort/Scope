// SPDX-License-Identifier: Apache-2.0

// Package update tells the user about a newer WorkFort: one that was released
// (GitHub is asked shortly after the start and every 6 hours), and one that
// already replaced the running program on disk, which a restart starts.
//
// Nothing is downloaded or installed here. A program that its user downloaded
// (SelfUpdate) gives the page the installer's address, which opens in the browser. Any
// other gives it the release's page only: the package manager or the store updates it.
// On Linux the page also gets the command for that, where one is known (linuxCommand).
package update

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop/internal/kit"
	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

const (
	updateEvent = "workfort://app-update"
	binaryEvent = "workfort://binary-updated"

	startupDelay   = 8 * time.Second
	checkInterval  = 6 * time.Hour
	binaryInterval = time.Minute

	stateFile = "app-update.json"
)

// Options of an Updater. ConfigDir, Version, Launch, Emit, Visible and Quit are
// required.
type Options struct {
	ConfigDir string
	Version   string // of this build; "0.1.0" and "dev" never see an update
	Launch    *Launch
	// Emit hands an event to the page.
	Emit func(event string, detail any)
	// UpdateEntry and RestartEntry are Desktop.SetUpdate and Desktop.SetRestart;
	// nil is fine.
	UpdateEntry  func(version string)
	RestartEntry func(show bool)
	// Visible: the main window isn't hidden in the tray.
	Visible func() bool
	// Checked is called after every check; nil is fine.
	Checked func()
	// Quit ends WorkFort, whose last act is then Relaunch: see Restarting.
	Quit func()
	// URL and Client are for tests; "" and nil: GitHub, over the default transport.
	URL    string
	Client *http.Client
	// OSRelease and LookPath are for tests; "" and nil: /etc/os-release and
	// exec.LookPath.
	OSRelease string
	LookPath  func(program string) (string, error)
}

// persisted is app-update.json, which the Rust app shares.
type persisted struct {
	DismissedVersion *string `json:"dismissed_version"`
	LastCheckedAt    *int64  `json:"last_checked_at"` // Unix milliseconds
}

// State is what the shell shows.
type State struct {
	CurrentVersion  string  `json:"current_version"`
	Platform        string  `json:"platform"` // linux, macos or windows
	Latest          *Latest `json:"latest"`
	UpdateAvailable bool    `json:"update_available"`
	// UpdateCommand is nil where no package manager is known to have WorkFort.
	UpdateCommand    *Command `json:"update_command"`
	Dismissed        bool     `json:"dismissed"` // the card for Latest
	DismissedVersion *string  `json:"dismissed_version"`
	Checking         bool     `json:"checking"`
	LastCheckedAt    *int64   `json:"last_checked_at"`
	// LastError: why the last check found nothing.
	LastError *string `json:"last_error"`
}

type Updater struct {
	o       Options
	running chan struct{} // one check at a time

	publishing sync.Mutex // events come in the order of the changes

	mu       sync.Mutex
	saved    persisted
	latest   *Latest
	checking bool
	why      string
}

func New(o Options) *Updater {
	if o.URL == "" {
		o.URL = ReleasesURL
	}
	if o.Client == nil {
		o.Client = &http.Client{}
	}
	if o.OSRelease == "" {
		o.OSRelease = osReleaseFile
	}
	if o.LookPath == nil {
		o.LookPath = exec.LookPath
	}
	return &Updater{o: o, running: make(chan struct{}, 1), saved: readSaved(o.ConfigDir)}
}

func readSaved(dir string) persisted {
	var p persisted
	data, err := os.ReadFile(filepath.Join(dir, stateFile))
	if err != nil {
		return p
	}
	if err := json.Unmarshal(data, &p); err != nil {
		slog.Warn("ignoring invalid "+stateFile, "error", err)
		return persisted{}
	}
	return p
}

// save writes what survives a restart. The caller holds u.mu.
func (u *Updater) save() error {
	data, err := kit.Pretty(u.saved)
	if err != nil {
		return err
	}
	return kit.WriteFile(filepath.Join(u.o.ConfigDir, stateFile), data)
}

// Run checks until ctx ends.
func (u *Updater) Run(ctx context.Context) {
	var wg sync.WaitGroup
	defer wg.Wait()
	wg.Go(func() {
		if !sleep(ctx, startupDelay) {
			return
		}
		for {
			u.check(ctx)
			if !sleep(ctx, checkInterval) {
				return
			}
		}
	})
	if u.o.Launch.binary == nil {
		return
	}
	for {
		u.refreshBinary()
		if !sleep(ctx, binaryInterval) {
			return
		}
	}
}

func sleep(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// Platform is linux, macos or windows.
func Platform() string {
	if runtime.GOOS == "darwin" {
		return "macos"
	}
	return runtime.GOOS
}

func (u *Updater) State() State {
	var command *Command
	if runtime.GOOS == "linux" {
		command = linuxCommand(u.o.OSRelease, u.o.LookPath) // each time: a helper may come later
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	s := State{CurrentVersion: display(u.o.Version), Platform: Platform(), Latest: u.latest, UpdateCommand: command,
		DismissedVersion: u.saved.DismissedVersion, Checking: u.checking, LastCheckedAt: u.saved.LastCheckedAt}
	if u.why != "" {
		why := u.why
		s.LastError = &why
	}
	if u.latest != nil {
		s.UpdateAvailable = !isDev(u.o.Version) && isNewer(u.latest.Version, u.o.Version)
		if d := u.saved.DismissedVersion; d != nil {
			_, ok := parseVersion(*d)
			s.Dismissed = ok && !isNewer(u.latest.Version, *d)
		}
	}
	return s
}

func (u *Updater) publish() State {
	u.publishing.Lock()
	defer u.publishing.Unlock()
	s := u.State()
	u.o.Emit(updateEvent, s)
	if u.o.UpdateEntry != nil {
		version := ""
		if s.UpdateAvailable {
			version = s.Latest.Version
		}
		u.o.UpdateEntry(version)
	}
	return s
}

// check asks for the latest release once. What goes wrong is in the state.
func (u *Updater) check(ctx context.Context) State {
	select {
	case u.running <- struct{}{}:
	case <-ctx.Done():
		return u.State()
	}
	defer func() { <-u.running }()
	u.mu.Lock()
	u.checking = true
	u.mu.Unlock()
	u.publish()

	latest, why := fetch(ctx, u.o.Client, u.o.URL, "WorkFort-Desktop/"+display(u.o.Version), runtime.GOOS, runtime.GOARCH)
	u.mu.Lock()
	u.checking = false
	switch {
	case ctx.Err() != nil: // WorkFort ends
	case why != "":
		u.why = why // and keep the last known release: offline doesn't hide an update
	default:
		now := time.Now().UnixMilli()
		u.latest, u.why, u.saved.LastCheckedAt = latest, "", &now
		if err := u.save(); err != nil {
			slog.Warn("update check", "error", err)
		}
	}
	u.mu.Unlock()
	if u.o.Checked != nil {
		u.o.Checked()
	}
	return u.publish()
}

// Currency is what the last check said, and when one last worked. State.UpdateAvailable is
// false when nothing is known, too: this tells the two apart.
func (u *Updater) Currency() (c domain.Currency, checked time.Time) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if at := u.saved.LastCheckedAt; at != nil {
		checked = time.UnixMilli(*at)
	}
	switch {
	// The latest release isn't kept over a restart; the time of the check is.
	case u.latest == nil || u.why != "" || isDev(u.o.Version):
		return domain.CurrencyUnknown, checked
	case isNewer(u.latest.Version, u.o.Version):
		return domain.UpdateAvailable, checked
	}
	return domain.UpToDate, checked
}

// dismiss hides the card for a version; for one that isn't, the latest release.
func (u *Updater) dismiss(v string) (State, error) {
	if err := func() error {
		u.mu.Lock()
		defer u.mu.Unlock()
		if _, ok := parseVersion(v); !ok {
			if u.latest == nil {
				return errors.New("no update to dismiss")
			}
			v = u.latest.Version
		}
		v = display(v)
		u.saved.DismissedVersion = &v
		return u.save()
	}(); err != nil {
		return State{}, err
	}
	return u.publish(), nil
}

// Commands are what the page may call; Invoke answers them.
var Commands = []string{"get_app_update_state", "check_for_app_update", "dismiss_app_update",
	"get_binary_updated", "restart_workfort"}

func (u *Updater) Invoke(ctx context.Context, command string, args json.RawMessage) (any, error) {
	switch command {
	case "get_app_update_state":
		return u.State(), nil
	case "check_for_app_update":
		// A page that goes away meanwhile doesn't make GitHub unreachable.
		return u.check(context.WithoutCancel(ctx)), nil
	case "dismiss_app_update":
		var in struct {
			Version string `json:"version"`
		}
		if err := kit.Decode(args, &in); err != nil {
			return nil, err
		}
		s, err := u.dismiss(in.Version)
		if err != nil {
			return nil, err
		}
		return s, nil
	case "get_binary_updated":
		return u.refreshBinary(), nil
	case "restart_workfort":
		return nil, u.Restart()
	}
	return nil, errors.New("unknown command")
}
