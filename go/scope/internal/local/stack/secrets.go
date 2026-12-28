// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
)

const (
	// KeychainService is the keychain service name of every Local WorkFort secret.
	KeychainService = "dev.workfort.local"
	// NetworkConfigKey is the key of the proxy and extra-certificate settings.
	NetworkConfigKey = "network-config"
)

// Keepers are the sign-in keepers, as named in `pylon local-init`
// (`--auth-keeper`, `--login-keeper`, `/seed/<keeper>/seed.json`).
var Keepers = []string{"auth-keeper", "login-keeper"}

// OIDCClientSecretKey is the key of the OIDC client secret Pylon issued to the
// app for fort.
func OIDCClientSecretKey(fort string) string { return "oidc.client_secret." + fort }

// KeeperKeyName is the key of the Hive key Pylon issued to keeper.
func KeeperKeyName(keeper string) string { return "hive.keeper_key." + keeper }

// KeeperKey is the stored Hive key of keeper; false when there is none, as in an
// install set up before Pylon v0.21.0.
func KeeperKey(s *SecretStore, keeper string) (string, bool, error) {
	v, ok, err := s.Get(KeeperKeyName(keeper))
	if err != nil || !ok || strings.TrimSpace(v) == "" {
		return "", false, err
	}
	return v, true, nil
}

// KeeperKeysPresent says whether both keepers' Hive keys are stored. Those keys
// can't be made later without a reset.
func KeeperKeysPresent(s *SecretStore) (bool, error) {
	for _, k := range Keepers {
		if _, ok, err := KeeperKey(s, k); err != nil || !ok {
			return false, err
		}
	}
	return true, nil
}

// SecretBackend is a place to keep secrets. Errors are sentences for people and
// never contain values. Get says false when there is no such secret; Delete is
// fine with that.
type SecretBackend interface {
	Get(key string) (string, bool, error)
	Set(key, value string) error
	Delete(key string) error
}

// FileSecrets keeps one 0600 file per key in a 0700 directory.
type FileSecrets struct{ Dir string }

func (f FileSecrets) path(key string) string {
	return filepath.Join(f.Dir, strings.Map(func(r rune) rune {
		if r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune(".-_", r) {
			return r
		}
		return '_'
	}, key))
}

func (f FileSecrets) Get(key string) (string, bool, error) {
	b, err := os.ReadFile(f.path(key))
	if errors.Is(err, fs.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("secret file: %w", cause(err))
	}
	return string(b), true, nil
}

func (f FileSecrets) Set(key, value string) error {
	if err := CreatePrivateDir(f.Dir); err != nil {
		return err
	}
	return WritePrivateFile(f.path(key), []byte(value))
}

func (f FileSecrets) Delete(key string) error {
	if err := os.Remove(f.path(key)); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fmt.Errorf("secret file: %w", cause(err))
	}
	return nil
}

// CreatePrivateDir creates dir and its parents, with mode 0700 on Unix.
func CreatePrivateDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create %s: %w", dir, cause(err))
	}
	return nil
}

// WritePrivateFile writes path atomically with mode 0600 on Unix (the per-user
// profile ACL on Windows).
func WritePrivateFile(path string, data []byte) (err error) {
	defer func() {
		if err != nil {
			err = fmt.Errorf("write %s: %w", path, cause(err))
		}
	}()
	// A new file with a name of its own, 0600 from the start: two writers can't
	// mix their contents, and no planted link is followed.
	f, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	defer func() {
		if err != nil {
			f.Close()
			os.Remove(f.Name())
		}
	}()
	if _, err = f.Write(data); err != nil {
		return err
	}
	if err = f.Sync(); err != nil {
		return err
	}
	if err = f.Close(); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

// SecretStore asks the keychain first, then the file fallback, for machines
// without a keychain (headless Linux), a locked one, or a value too long for it.
type SecretStore struct {
	keychain SecretBackend
	file     FileSecrets
}

// OSSecrets is the OS keychain with a file fallback in dir.
func OSSecrets(dir string) *SecretStore { return NewSecretStore(OSKeychain{}, dir) }

// NewSecretStore uses keychain, which may be nil, with a file fallback in dir.
func NewSecretStore(keychain SecretBackend, dir string) *SecretStore {
	return &SecretStore{keychain: keychain, file: FileSecrets{Dir: dir}}
}

func (s *SecretStore) Get(key string) (string, bool, error) {
	if s.keychain != nil {
		v, ok, err := s.keychain.Get(key)
		if err != nil {
			slog.Debug("trying the secret file", "error", err)
		} else if ok {
			return v, true, nil
		}
	}
	return s.file.Get(key)
}

func (s *SecretStore) Set(key, value string) error {
	if s.keychain == nil {
		return s.file.Set(key, value)
	}
	err := s.keychain.Set(key, value)
	if err == nil {
		// Don't leave an older plaintext copy behind.
		_ = s.file.Delete(key)
		return nil
	}
	slog.Warn("keeping the secret in a 0600 file instead", "error", err)
	if err := s.file.Set(key, value); err != nil {
		return err
	}
	// Get asks the keychain first: an older value there (the new one may only be
	// too long for it) would hide the file.
	_ = s.keychain.Delete(key)
	return nil
}

func (s *SecretStore) Delete(key string) error {
	if s.keychain != nil {
		if err := s.keychain.Delete(key); err != nil {
			slog.Warn("deleting the 0600 secret file copy only", "error", err)
		}
	}
	return s.file.Delete(key)
}
