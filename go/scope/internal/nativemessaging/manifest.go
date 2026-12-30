// SPDX-License-Identifier: Apache-2.0

package nativemessaging

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"unicode/utf8"
)

var (
	// ErrExtensionID is a text that isn't the ID of a Chrome extension.
	ErrExtensionID = errors.New("not the ID of a Chrome extension")
	// ErrHostPath is a program that a manifest can't name.
	ErrHostPath = errors.New("the native messaging host needs an absolute path")
)

var extensionID = regexp.MustCompile(`^[a-p]{32}$`)

type manifest struct {
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Path           string   `json:"path"`
	Type           string   `json:"type"`
	AllowedOrigins []string `json:"allowed_origins"`
}

// Manifest is the file by which a browser finds the program at hostPath. Only the
// extension with this ID may start it.
func Manifest(hostPath, extension string) ([]byte, error) {
	if !extensionID.MatchString(extension) {
		return nil, ErrExtensionID
	}
	if !filepath.IsAbs(hostPath) || !utf8.ValidString(hostPath) {
		return nil, ErrHostPath
	}
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	e.SetIndent("", "  ")
	err := e.Encode(manifest{
		Name:           HostName,
		Description:    "WorkFort browser co-pilot",
		Path:           filepath.Clean(hostPath),
		Type:           "stdio",
		AllowedOrigins: []string{"chrome-extension://" + extension + "/"},
	})
	return b.Bytes(), err
}

// Browser is a browser that takes the extension.
type Browser string

const (
	Chrome   Browser = "Chrome"
	Chromium Browser = "Chromium"
	Brave    Browser = "Brave"
	Edge     Browser = "Edge"
)

// Place is where a browser looks for the manifest.
type Place struct {
	Browser Browser
	// File is the manifest. On Windows all browsers share one.
	File string
	// RegistryKey is below HKEY_CURRENT_USER; its default value is File. Windows only.
	RegistryKey string
}

// places are those of the current user on goos. root is the folder that systemRoot has
// for this system.
func places(goos, root string) ([]Place, error) {
	const file = HostName + ".json"
	if !filepath.IsAbs(root) {
		return nil, errors.New("the folder for native messaging manifests needs an absolute path")
	}
	in := func(b Browser, profile ...string) Place {
		return Place{Browser: b, File: filepath.Join(root, filepath.Join(profile...), "NativeMessagingHosts", file)}
	}
	switch goos {
	case "linux":
		return []Place{in(Chrome, "google-chrome"), in(Chromium, "chromium"), in(Brave, "BraveSoftware", "Brave-Browser"),
			in(Edge, "microsoft-edge")}, nil
	case "darwin":
		return []Place{in(Chrome, "Google", "Chrome"), in(Chromium, "Chromium"), in(Brave, "BraveSoftware", "Brave-Browser"),
			in(Edge, "Microsoft Edge")}, nil
	case "windows":
		key := func(b Browser, vendor string) Place {
			p := in(b, "com.workfort.app")
			p.RegistryKey = `Software\` + vendor + `\NativeMessagingHosts\` + HostName
			return p
		}
		return []Place{key(Chrome, `Google\Chrome`), key(Brave, `BraveSoftware\Brave-Browser`), key(Edge, `Microsoft\Edge`)}, nil
	}
	return nil, fmt.Errorf("no native messaging hosts on %s", goos)
}

// systemRoot is the current user's folder that has the browsers' profiles: $XDG_CONFIG_HOME
// or ~/.config, ~/Library/Application Support; on Windows, where the registry says the
// rest, %LocalAppData%.
func systemRoot() (string, error) {
	if runtime.GOOS == "windows" {
		return os.UserCacheDir()
	}
	return os.UserConfigDir()
}

// registry is HKEY_CURRENT_USER, as far as it is needed.
type registry interface {
	// Set makes the key if needed, and sets its default value.
	Set(key, value string) error
	// Delete removes the key. One that isn't there is no error.
	Delete(key string) error
}

// Installer registers the host with the browsers of the current user, whether they are
// installed or not: one that comes later finds it too.
type Installer struct {
	places   []Place
	registry registry
}

// NewInstaller is for this system and user.
func NewInstaller() (*Installer, error) {
	root, err := systemRoot()
	if err != nil {
		return nil, err
	}
	return newInstaller(runtime.GOOS, root, userRegistry)
}

func newInstaller(goos, root string, r registry) (*Installer, error) {
	p, err := places(goos, root)
	if err != nil {
		return nil, err
	}
	return &Installer{places: p, registry: r}, nil
}

// Places are where Install writes.
func (i *Installer) Places() []Place { return append([]Place(nil), i.places...) }

// Install lets the extension with this ID, and no other, start the program at hostPath.
// It replaces an earlier manifest, and writes nothing that is there already. When one
// browser fails, the others still get theirs.
func (i *Installer) Install(hostPath, extension string) error {
	content, err := Manifest(hostPath, extension)
	if err != nil {
		return err
	}
	var errs []error
	for _, p := range i.places {
		err := replace(p.File, content)
		if err == nil && p.RegistryKey != "" {
			err = i.registry.Set(p.RegistryKey, p.File)
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("register with %s: %w", p.Browser, err))
		}
	}
	return errors.Join(errs...)
}

// Uninstall removes what Install wrote, and leaves the folders. It is no error if
// nothing is there.
func (i *Installer) Uninstall() error {
	var errs []error
	for _, p := range i.places {
		var err error
		if p.RegistryKey != "" {
			err = i.registry.Delete(p.RegistryKey)
		}
		if e := os.Remove(p.File); !errors.Is(e, fs.ErrNotExist) {
			err = errors.Join(err, e)
		}
		if err != nil {
			errs = append(errs, fmt.Errorf("remove from %s: %w", p.Browser, err))
		}
	}
	return errors.Join(errs...)
}

// replace writes the file in one step: a browser reads the old one or the new one.
func replace(path string, content []byte) error {
	if old, err := os.ReadFile(path); err == nil && bytes.Equal(old, content) {
		return nil
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, "."+HostName+"-*") // only for this user
	if err != nil {
		return err
	}
	_, err = f.Write(content)
	if err = errors.Join(err, f.Sync(), f.Close()); err == nil {
		err = os.Rename(f.Name(), path)
	}
	if err != nil {
		os.Remove(f.Name())
	}
	return err
}
