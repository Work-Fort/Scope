// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"fmt"
	"unicode/utf8"
)

// OSKeychain is the macOS Keychain, the Windows Credential Manager or the Secret
// Service of a Linux desktop. The Rust app reads and writes the same items
// through its keyring library, so names and encodings are that library's.
type OSKeychain struct{}

func (OSKeychain) Get(key string) (string, bool, error) {
	v, ok, err := keychainGet(key)
	if err == nil && ok && !utf8.ValidString(v) {
		err = fmt.Errorf("the stored value is not text")
	}
	if err != nil {
		return "", false, fmt.Errorf("keychain: %w", err)
	}
	return v, ok, nil
}

func (OSKeychain) Set(key, value string) error {
	if err := keychainSet(key, value); err != nil {
		return fmt.Errorf("keychain: %w", err)
	}
	return nil
}

func (OSKeychain) Delete(key string) error {
	if err := keychainDelete(key); err != nil {
		return fmt.Errorf("keychain: %w", err)
	}
	return nil
}
