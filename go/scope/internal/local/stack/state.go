// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

const (
	LocalFortID = "local"
	// LocalFortName is what users see. Never "Scope".
	LocalFortName = "Local WorkFort"
	// LocalClientID is Pylon's local sign-in client.
	LocalClientID    = "workfort-app"
	LocalRedirectURI = "http://127.0.0.1:16199/auth/callback"

	maxWizard = 256 * 1024
)

// LocalPaths is the state in `<config>/local/`.
type LocalPaths struct {
	Dir string
	// Keychain replaces the OS keychain, and FileSecrets leaves it out. For
	// tests: they must not touch the keychain of whoever runs them.
	Keychain    SecretBackend
	FileSecrets bool
}

func NewLocalPaths(configDir string) LocalPaths {
	return LocalPaths{Dir: filepath.Join(configDir, "local")}
}

func (p LocalPaths) Config() string     { return filepath.Join(p.Dir, "config.json") }
func (p LocalPaths) Fort() string       { return filepath.Join(p.Dir, "fort.json") }
func (p LocalPaths) Wizard() string     { return filepath.Join(p.Dir, "wizard.json") }
func (p LocalPaths) QuitPolicy() string { return filepath.Join(p.Dir, "quit-policy.json") }

// StackChannel is the update channel document applied by the last stack update.
func (p LocalPaths) StackChannel() string { return filepath.Join(p.Dir, "stack-channel.json") }

// KeeperShareDir is the folder a keeper shares its sign-ins in, as the host sees
// it. The keepers' folders are siblings, so neither is inside the other.
func (p LocalPaths) KeeperShareDir(keeper string) string { return filepath.Join(p.Dir, keeper) }
func (p LocalPaths) SecretsDir() string                  { return filepath.Join(p.Dir, "secrets") }

func (p LocalPaths) Secrets() *SecretStore {
	switch {
	case p.FileSecrets:
		return NewSecretStore(nil, p.SecretsDir())
	case p.Keychain != nil:
		return NewSecretStore(p.Keychain, p.SecretsDir())
	}
	return OSSecrets(p.SecretsDir())
}

// Read decodes the JSON file at path into v; false when there is no such file.
func (p LocalPaths) Read(path string, v any) (bool, error) {
	b, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("read %s: %w", path, cause(err))
	}
	if err := json.Unmarshal(b, v); err != nil {
		return false, fmt.Errorf("invalid %s: %w", path, err)
	}
	return true, nil
}

// Write replaces the file at path with v as indented JSON, for this user only.
func (p LocalPaths) Write(path string, v any) error {
	if err := CreatePrivateDir(p.Dir); err != nil {
		return err
	}
	data, err := plainJSON(v, "  ")
	if err != nil {
		return err
	}
	return WritePrivateFile(path, data)
}

// Remove is fine with a file that isn't there.
func (p LocalPaths) Remove(path string) error {
	if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("remove %s: %w", path, cause(err))
	}
	return nil
}

// LoadConfig is nil before the first setup.
func (p LocalPaths) LoadConfig() (*LocalConfig, error) {
	var c LocalConfig
	if found, err := p.Read(p.Config(), &c); err != nil || !found {
		return nil, err
	}
	return &c, nil
}

func (p LocalPaths) SaveConfig(c *LocalConfig) error { return p.Write(p.Config(), c) }

// LocalConfig is the frozen Local WorkFort settings. The port block is fixed
// before `local-init` (the token issuer contains Pylon's port) and only changes
// with `local_reset`.
type LocalConfig struct {
	// EngineEndpoint is `unix://…`, `npipe://…` or `tcp://…`.
	EngineEndpoint string `json:"engine_endpoint"`
	// EngineFlavor is "docker" or "podman".
	EngineFlavor string `json:"engine_flavor"`
	// PortBase is the first port of the frozen host port block.
	PortBase uint16 `json:"port_base"`
	// HostAlias is how containers reach the host.
	HostAlias string `json:"host_alias"`
	// Initialized once `local-init` succeeded and the seed volumes are gone.
	Initialized   bool    `json:"initialized"`
	InitializedAt *string `json:"initialized_at"`
	// MaxWorkers is how many agents Flow runs at once (preflight's hint).
	MaxWorkers *uint32 `json:"max_workers"`
	// GamePort is the host port games open on, chosen once: game addresses contain it.
	GamePort *uint16 `json:"game_port"`
	// AppGateway once Pylon and Combine share the key that games need.
	AppGateway bool `json:"app_gateway"`
}

// UnmarshalJSON refuses a file without the settings that have no default: with
// port 0 or no engine the app would act on another install than the user's.
func (c *LocalConfig) UnmarshalJSON(b []byte) error {
	if err := require(b, "engine_endpoint", "engine_flavor", "port_base", "host_alias", "initialized"); err != nil {
		return err
	}
	type plain LocalConfig
	return json.Unmarshal(b, (*plain)(c))
}

// LocalFortEntry is the fort entry Local WorkFort registers.
type LocalFortEntry struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	// Local is always false: the fort uses Pylon discovery.
	Local bool   `json:"local"`
	Pylon string `json:"pylon"`
	// Managed makes the UI show start/stop/status/logs/reset for it.
	Managed     bool   `json:"managed"`
	IssuerURL   string `json:"issuer_url"`
	ClientID    string `json:"client_id"`
	RedirectURI string `json:"redirect_uri"`
}

func NewLocalFortEntry(pylonURL string) LocalFortEntry {
	return LocalFortEntry{
		ID: LocalFortID, Name: LocalFortName, Pylon: pylonURL, Managed: true,
		IssuerURL: pylonURL, ClientID: LocalClientID, RedirectURI: LocalRedirectURI,
	}
}

func (f *LocalFortEntry) UnmarshalJSON(b []byte) error {
	if err := require(b, "id", "name", "local", "pylon", "managed", "issuer_url", "client_id", "redirect_uri"); err != nil {
		return err
	}
	type plain LocalFortEntry
	return json.Unmarshal(b, (*plain)(f))
}

// QuitPolicy is what happens to the containers when the app quits. By default
// they keep running so agents keep working.
type QuitPolicy struct {
	StopOnQuit bool `json:"stop_on_quit"`
}

func (p LocalPaths) QuitPolicyGet() (QuitPolicy, error) {
	var q QuitPolicy
	_, err := p.Read(p.QuitPolicy(), &q)
	return q, err
}

func (p LocalPaths) QuitPolicySet(q QuitPolicy) error { return p.Write(p.QuitPolicy(), q) }

// WizardGet is the onboarding wizard's resumable state, opaque to the app; nil
// (JSON null) when there is none.
func (p LocalPaths) WizardGet() (json.RawMessage, error) {
	var v json.RawMessage
	if found, err := p.Read(p.Wizard(), &v); err != nil || !found {
		return nil, err
	}
	return v, nil
}

func (p LocalPaths) WizardSet(v json.RawMessage) error {
	var compact bytes.Buffer
	if len(v) == 0 || string(bytes.TrimSpace(v)) == "null" {
		return p.Remove(p.Wizard())
	}
	if err := json.Compact(&compact, v); err != nil {
		return fmt.Errorf("invalid wizard state: %w", err)
	}
	if compact.Len() > maxWizard {
		return errors.New("wizard state is too large")
	}
	return p.Write(p.Wizard(), v)
}

// plainJSON is v as serde_json writes it: no HTML escapes, no final newline.
func plainJSON(v any, indent string) ([]byte, error) {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", indent)
	if err := enc.Encode(v); err != nil {
		return nil, err
	}
	return bytes.TrimSuffix(b.Bytes(), []byte("\n")), nil
}

func require(b []byte, names ...string) error {
	var have map[string]json.RawMessage
	if err := json.Unmarshal(b, &have); err != nil {
		return err
	}
	for _, n := range names {
		if v, ok := have[n]; !ok || string(v) == "null" {
			return fmt.Errorf("missing field `%s`", n)
		}
	}
	return nil
}

// cause drops the path that os errors repeat: our messages name it already.
func cause(err error) error {
	var p *fs.PathError
	if errors.As(err, &p) {
		return p.Err
	}
	var l *os.LinkError
	if errors.As(err, &l) {
		return l.Err
	}
	return err
}
