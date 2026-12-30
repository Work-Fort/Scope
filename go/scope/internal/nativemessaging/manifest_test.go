// SPDX-License-Identifier: Apache-2.0

package nativemessaging

import (
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

const testExtension = "abcdefghijklmnopabcdefghijklmnop"

func hostPath(t *testing.T) string { return filepath.Join(t.TempDir(), "WorkFort & Co", "workfort") }

type fakeRegistry map[string]string

func (r fakeRegistry) Set(key, value string) error { r[key] = value; return nil }
func (r fakeRegistry) Delete(key string) error     { delete(r, key); return nil }

func TestManifest(t *testing.T) {
	host := hostPath(t)
	b, err := Manifest(host, testExtension)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"name":"app.workfort.browser_bridge","description":"WorkFort browser co-pilot","path":"` + strings.ReplaceAll(host, `\`, `\\`) +
		`","type":"stdio","allowed_origins":["chrome-extension://` + testExtension + `/"]}`
	if !same(t, b, []byte(want)) {
		t.Errorf("%s", b)
	}
	for _, id := range []string{"", "*", testExtension[1:], testExtension + "a", strings.ToUpper(testExtension), testExtension[1:] + "q", testExtension[1:] + "1",
		testExtension + "\n", testExtension + "/", "*" + testExtension[1:], testExtension + `/","chrome-extension://*`, "chrome-extension://" + testExtension + "/"} {
		if _, err := Manifest(host, id); !errors.Is(err, ErrExtensionID) {
			t.Errorf("%q: %v", id, err)
		}
	}
	for _, path := range []string{"", "workfort", "./workfort", host + "\xff"} {
		if _, err := Manifest(path, testExtension); !errors.Is(err, ErrHostPath) {
			t.Errorf("%q: %v", path, err)
		}
	}
}

func files(t *testing.T, root string) map[string]string {
	t.Helper()
	found := map[string]string{}
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := os.ReadFile(p)
		rel, _ := filepath.Rel(root, p)
		found[filepath.ToSlash(rel)] = string(b)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return found
}

func TestInstallAndUninstall(t *testing.T) {
	const name = "/NativeMessagingHosts/app.workfort.browser_bridge.json"
	for goos, want := range map[string][]string{
		"linux":   {"google-chrome" + name, "chromium" + name, "BraveSoftware/Brave-Browser" + name, "microsoft-edge" + name},
		"darwin":  {"Google/Chrome" + name, "Chromium" + name, "BraveSoftware/Brave-Browser" + name, "Microsoft Edge" + name},
		"windows": {"com.workfort.app" + name},
	} {
		t.Run(goos, func(t *testing.T) {
			root, registry := t.TempDir(), fakeRegistry{}
			other := filepath.Join(root, filepath.Dir(filepath.FromSlash(want[0])), "com.example.other.json")
			if err := errors.Join(os.MkdirAll(filepath.Dir(other), 0o700), os.WriteFile(other, []byte("{}"), 0o600)); err != nil {
				t.Fatal(err)
			}
			before := files(t, root)
			i, err := newInstaller(goos, root, registry)
			if err != nil {
				t.Fatal(err)
			}
			old, host := hostPath(t), hostPath(t)
			if err := i.Install(old, testExtension); err != nil {
				t.Fatal(err)
			}
			if err := i.Install(host, testExtension); err != nil {
				t.Fatal(err)
			}
			content, _ := Manifest(host, testExtension)
			expected := maps.Clone(before)
			for _, p := range want {
				expected[p] = string(content)
			}
			if got := files(t, root); !maps.Equal(got, expected) {
				t.Errorf("installed %q", got)
			}
			if goos == "windows" {
				file := filepath.Join(root, filepath.FromSlash(want[0]))
				keys := fakeRegistry{}
				for _, browser := range []string{`Google\Chrome`, `BraveSoftware\Brave-Browser`, `Microsoft\Edge`} {
					keys[`Software\`+browser+`\NativeMessagingHosts\app.workfort.browser_bridge`] = file
				}
				if !maps.Equal(registry, keys) {
					t.Errorf("registry: %q", registry)
				}
			}

			// Again: nothing is written.
			file := i.Places()[0].File
			past := time.Now().Add(-time.Hour).Truncate(time.Second)
			if err := errors.Join(os.Chtimes(file, past, past), i.Install(host, testExtension)); err != nil {
				t.Fatal(err)
			}
			if s, err := os.Stat(file); err != nil || !s.ModTime().Equal(past) {
				t.Errorf("written again: %v", err)
			}
			if err := i.Install(host, "*"); !errors.Is(err, ErrExtensionID) || !maps.Equal(files(t, root), expected) {
				t.Errorf("a refused install: %v", err)
			}

			for range 2 {
				if err := i.Uninstall(); err != nil {
					t.Fatal(err)
				}
				if got := files(t, root); !maps.Equal(got, before) || len(registry) != 0 {
					t.Errorf("left: %q, %q", got, registry)
				}
			}
		})
	}
}

func TestOneBrowserFailsAlone(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "google-chrome"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	i, err := newInstaller("linux", root, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := i.Install(hostPath(t), testExtension); err == nil || !strings.Contains(err.Error(), "Chrome") {
		t.Errorf("%v", err)
	}
	if got := files(t, root); len(got) != 4 { // the file in the way, and three manifests
		t.Errorf("%q", got)
	}
}

func TestPlacesOfThisUser(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", "")
	t.Setenv("LocalAppData", home)
	config := map[string]string{"linux": filepath.Join(home, ".config"), "darwin": filepath.Join(home, "Library", "Application Support"), "windows": home}[runtime.GOOS]
	check := func(root string) {
		t.Helper()
		i, err := NewInstaller()
		if err != nil {
			t.Fatal(err)
		}
		for _, p := range i.Places() {
			if !strings.HasPrefix(p.File, root+string(filepath.Separator)) {
				t.Errorf("%s is not in %s", p.File, root)
			}
		}
	}
	check(config)
	if runtime.GOOS == "linux" {
		xdg := t.TempDir()
		t.Setenv("XDG_CONFIG_HOME", xdg)
		check(xdg)
	}
	if _, err := newInstaller("linux", "relative", nil); err == nil {
		t.Error("a relative folder")
	}
	if _, err := newInstaller("android", home, nil); err == nil {
		t.Error("a system without native messaging")
	}
}
