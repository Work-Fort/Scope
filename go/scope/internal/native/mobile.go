// SPDX-License-Identifier: Apache-2.0

package native

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/host"
	"github.com/Work-Fort/Scope/go/scope/internal/presence"
)

// androidCommands are what the page may ask of the Android app. None approves,
// signs or returns a secret: those that lead to an approval only open its window.
var androidCommands = []string{
	"android_state", "android_open_custom_tab",
	"android_sudo_open", "android_hardware_key_open", "android_hardware_key_status",
	"android_notification_permission", "android_battery_exemption", "android_notification_preferences_set",
	"android_push_retry", "android_critical_dismiss", "android_sounds_set", "android_sound_mode", "android_sounds_retain",
	"android_store_update_check", "android_store_update_open",
	"android_system_bars", "android_back_intercept",
}

// Android is the Go side of the Android app: one private host for as long as the
// process runs. cmd/scope-android connects it to Kotlin.
type Android struct {
	// App asks Kotlin: a page's command, or one of open_url, auth_changed and client_info.
	App func(method string, args []byte) ([]byte, error)

	starting sync.Mutex
	ready    chan struct{} // closed once host is set
	host     *host.Host
	presence *presence.Reporter
	keys     hardwareKeys
}

func NewAndroid(app func(method string, args []byte) ([]byte, error)) *Android {
	a := &Android{App: app, ready: make(chan struct{})}
	a.presence = presence.New(func() presence.Host { return a.host }, a.client)
	return a
}

// client asks Kotlin about the app. Not a command of the page.
func (a *Android) client(context.Context) (domain.Client, error) {
	out, err := a.App("client_info", []byte("{}"))
	if err != nil {
		return domain.Client{}, err
	}
	var in struct {
		Version   string `json:"version"`
		OSVersion string `json:"os_version"`
		Channel   string `json:"install_channel"`
		// Currency is up_to_date, update_available or unknown.
		Currency  string `json:"currency"`
		CheckedAt int64  `json:"checked_at"` // Unix milliseconds; 0: never
	}
	if err := json.Unmarshal(out, &in); err != nil || in.Version == "" {
		return domain.Client{}, errors.New("the app gave no answer")
	}
	c := domain.Client{Platform: "android", Version: in.Version, OSVersion: in.OSVersion, Channel: in.Channel}
	switch in.Currency {
	case "up_to_date":
		c.Currency = domain.UpToDate
	case "update_available":
		c.Currency = domain.UpdateAvailable
	}
	if in.CheckedAt > 0 {
		c.CheckedAt = time.UnixMilli(in.CheckedAt)
	}
	return c, nil
}

// AndroidConfig is what Kotlin starts the host with.
type AndroidConfig struct {
	Database string `json:"database"`
	// Package is the APK; the shell's build is in its folder Shell.
	Package string `json:"package"`
	Shell   string `json:"shell"`
	// CABundle is a PEM file with the certificates the user installed, or "".
	CABundle string `json:"ca_bundle"`
	Temp     string `json:"temp"`
}

// Start runs the host, once: later calls do nothing.
func (a *Android) Start(ctx context.Context, c AndroidConfig) error {
	a.starting.Lock()
	defer a.starting.Unlock()
	if a.host != nil {
		return nil
	}
	// A library doesn't get the variables that Kotlin sets.
	for name, value := range map[string]string{"WORKFORT_CA_BUNDLE": c.CABundle, "TMPDIR": c.Temp} {
		if value != "" {
			if err := os.Setenv(name, value); err != nil {
				return err
			}
		}
	}
	web, err := openPackage(c.Package, c.Shell)
	if err != nil {
		return err
	}
	h, err := Start(ctx, Options{
		Web: web, Database: c.Database, Commands: androidCommands, Native: a.native, OwnStreams: true,
		OpenURL: func(url string) error {
			args, _ := json.Marshal(map[string]string{"url": url})
			_, err := a.App("open_url", args)
			return err
		},
		AuthChanged: func() { a.App("auth_changed", []byte("{}")) },
		// Notifications carry the names of the forts.
		FortsChanged: func() { a.presence.Wake(); go a.App("auth_changed", []byte("{}")) },
	})
	if err != nil {
		return err
	}
	a.host = h
	close(a.ready)
	go a.presence.Run(ctx)
	return nil
}

func (a *Android) native(_ context.Context, command string, args json.RawMessage) (any, error) {
	if len(args) == 0 {
		args = json.RawMessage("{}")
	}
	out, err := a.App(command, args)
	if err != nil {
		return nil, err
	}
	if len(out) == 0 {
		return nil, nil
	}
	if !json.Valid(out) {
		return nil, errors.New("the app gave no answer")
	}
	return json.RawMessage(out), nil
}

const (
	// startWait is how long a call from a service waits for the host to start.
	startWait = 30 * time.Second
	callLimit = 40 * time.Second
)

func (a *Android) running() (*host.Host, error) {
	select {
	case <-a.ready:
		return a.host, nil
	case <-time.After(startWait):
		return nil, errors.New("WorkFort has not started")
	}
}

// Call is a request of Kotlin, not of the page. The answer can hold secrets.
func (a *Android) Call(method string, args []byte) (any, error) {
	h, err := a.running()
	if err != nil {
		return nil, err
	}
	var in struct {
		Refused string `json:"refused"`
		Path    string `json:"path"`
		Fort    string `json:"fort"`
	}
	if err := json.Unmarshal(args, &in); err != nil {
		return nil, errors.New("invalid arguments")
	}
	ctx, cancel := context.WithTimeout(context.Background(), callLimit)
	defer cancel()
	switch method {
	case "bootstrap":
		return h.Bootstrap(), nil
	case "notification_auth":
		auth, err := h.NotificationAuth(ctx, in.Fort, in.Refused)
		if auth == nil {
			return nil, err
		}
		return auth, nil
	case "notification_accounts":
		return h.NotificationAccounts(ctx)
	case "renew_session":
		return h.RenewSession(ctx, in.Fort, in.Refused)
	case "download_link":
		return h.DownloadLink(ctx, in.Path)
	}
	return nil, fmt.Errorf("unknown method %q", method)
}

// ApplyFrame and MarkRead are BellNative's.
// fort is the one whose stream or message it is; "" is the one that the app shows.
func (a *Android) ApplyFrame(fort, service, frame string) bool {
	h, err := a.running()
	if err != nil {
		return false
	}
	h.ApplyFrame(context.Background(), fort, service, []byte(frame))
	return true
}

func (a *Android) MarkRead(fort, service string, id int64) bool {
	h, err := a.running()
	return err == nil && h.MarkSourceRead(context.Background(), fort, service, id) == nil
}

// packageFS is a folder of a ZIP file. Its files can seek, as net/http needs.
type packageFS struct{ files fs.FS }

func openPackage(name, folder string) (fs.FS, error) {
	z, err := zip.OpenReader(name) // stays open as long as the process runs
	if err != nil {
		return nil, fmt.Errorf("the app's files can't be read: %w", err)
	}
	files, err := fs.Sub(z, strings.Trim(folder, "/"))
	if err == nil {
		_, err = fs.Stat(files, "index.html")
	}
	if err != nil {
		z.Close()
		return nil, fmt.Errorf("the app has no shell: %w", err)
	}
	return packageFS{files}, nil
}

func (p packageFS) Open(name string) (fs.File, error) {
	f, err := p.files.Open(name)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil || info.IsDir() {
		return f, err
	}
	defer f.Close()
	b, err := io.ReadAll(f)
	if err != nil {
		return nil, err
	}
	return packageFile{bytes.NewReader(b), info}, nil
}

func (p packageFS) Stat(name string) (fs.FileInfo, error) { return fs.Stat(p.files, name) }

type packageFile struct {
	*bytes.Reader
	info fs.FileInfo
}

func (f packageFile) Stat() (fs.FileInfo, error) { return f.info, nil }
func (packageFile) Close() error                 { return nil }
