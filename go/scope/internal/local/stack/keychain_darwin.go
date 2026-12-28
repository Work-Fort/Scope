// SPDX-License-Identifier: Apache-2.0

package stack

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"time"
)

const (
	securityTool = "/usr/bin/security"
	// macOS may ask the user to unlock the keychain or to allow the access: always
	// for an item that the Rust app made.
	securityTimeout = 2 * time.Minute
	// errSecItemNotFound, as the tool's exit code.
	securityNotFound = 44
)

// security returns what the tool printed on standard error, and its exit code.
func security(stdin string, args ...string) (string, int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), securityTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, securityTool, args...)
	cmd.Stdin = strings.NewReader(stdin)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	err := cmd.Run()
	var exit *exec.ExitError
	if errors.As(err, &exit) && ctx.Err() == nil {
		return stderr.String(), exit.ExitCode(), nil
	}
	return stderr.String(), 0, err
}

func keychainGet(key string) (string, bool, error) {
	out, code, err := security("", "find-generic-password", "-s", KeychainService, "-a", key, "-g")
	switch {
	case err != nil:
		return "", false, err
	case code == securityNotFound:
		return "", false, nil
	case code != 0:
		return "", false, fmt.Errorf("the security tool failed with code %d", code)
	}
	v, err := securityPassword(out)
	return v, err == nil, err
}

func keychainSet(key, value string) error {
	line, err := securitySetCommand(KeychainService, key, value)
	if err != nil {
		return err
	}
	if _, code, err := security(line, "-i"); err != nil {
		return err
	} else if code != 0 {
		return fmt.Errorf("the security tool failed with code %d", code)
	}
	// In this mode the exit code need not tell of a failed command.
	if got, ok, err := keychainGet(key); err != nil {
		return err
	} else if !ok || got != value {
		return errors.New("the keychain did not keep the value")
	}
	return nil
}

func keychainDelete(key string) error {
	_, code, err := security("", "delete-generic-password", "-s", KeychainService, "-a", key)
	if err == nil && code != 0 && code != securityNotFound {
		err = fmt.Errorf("the security tool failed with code %d", code)
	}
	return err
}
