// SPDX-License-Identifier: Apache-2.0

// Package config reads scope-server's config.yaml, the same file and format as
// the Rust server's.
package config

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"

	"go.yaml.in/yaml/v3"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

type Config struct {
	Listen   string `yaml:"listen"`
	Database string `yaml:"database"`
	// PublicOrigin is the origin browsers open Scope at (https://scope.example.com),
	// for a reverse proxy that changes Host. Requests from other origins can't use
	// the signed-in user's session. Without it, the request's own host counts.
	PublicOrigin string          `yaml:"public_origin"`
	Forts        map[string]Fort `yaml:"forts"`
}

type Fort struct {
	Local *bool   `yaml:"local"` // default true
	Pylon *string `yaml:"pylon"`
	// Embedded: see domain.Fort.
	Embedded bool `yaml:"embedded"`
	// PassportURL is the fort's sign-in service, the only one that gets the
	// session cookie. Without it, the one Pylon names is used.
	PassportURL string `yaml:"passport_url"`
	Services    []struct {
		URL string `yaml:"url"`
	} `yaml:"services"`
}

// xdg follows the `directories` crate, which scope-core uses.
func xdg(env, home, mac, windows string) string {
	h, _ := os.UserHomeDir()
	switch runtime.GOOS {
	case "darwin":
		return filepath.Join(h, "Library", "Application Support", mac)
	case "windows":
		return filepath.Join(os.Getenv("APPDATA"), windows)
	}
	if v := os.Getenv(env); filepath.IsAbs(v) {
		return filepath.Join(v, "workfort")
	}
	return filepath.Join(h, home, "workfort")
}

// Dir is $XDG_CONFIG_HOME/workfort or ~/.config/workfort.
func Dir() string { return xdg("XDG_CONFIG_HOME", ".config", "workfort", `workfort\config`) }

// DataDir is $XDG_DATA_HOME/workfort or ~/.local/share/workfort.
func DataDir() string { return xdg("XDG_DATA_HOME", ".local/share", "workfort", `workfort\data`) }

// Load reads config.yaml; without the file it returns the defaults.
func Load() (*Config, error) {
	c, err := LoadFrom(filepath.Join(Dir(), "config.yaml"))
	if errors.Is(err, fs.ErrNotExist) {
		return parse(nil)
	}
	return c, err
}

func LoadFrom(path string) (*Config, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("config error: read: %w", err)
	}
	c, err := parse(b)
	if err != nil {
		return nil, fmt.Errorf("config error: parse %s: %w", path, err)
	}
	return c, nil
}

func parse(b []byte) (*Config, error) {
	c := &Config{Listen: "127.0.0.1:16100", Database: filepath.Join(DataDir(), "scope.db")}
	if err := yaml.Unmarshal(b, c); err != nil {
		return nil, err
	}
	return c, nil
}

// PassportURLs is the configured sign-in service per fort.
func (c *Config) PassportURLs() map[string]string {
	out := map[string]string{}
	for name, f := range c.Forts {
		if u := strings.TrimRight(strings.TrimSpace(f.PassportURL), "/"); u != "" {
			out[name] = u
		}
	}
	return out
}

// DomainForts lists the forts by name.
func (c *Config) DomainForts() []domain.Fort {
	var out []domain.Fort
	for name, f := range c.Forts {
		d := domain.Fort{Name: name, Local: f.Local == nil || *f.Local, Pylon: f.Pylon, Embedded: f.Embedded, Services: []domain.ServiceConfig{}}
		for _, s := range f.Services {
			d.Services = append(d.Services, domain.ServiceConfig{URL: s.URL})
		}
		out = append(out, d)
	}
	slices.SortFunc(out, func(a, b domain.Fort) int { return strings.Compare(a.Name, b.Name) })
	return out
}
