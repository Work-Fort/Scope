// SPDX-License-Identifier: Apache-2.0

//go:build linux || darwin

package shellbridge

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
)

// command runs a program of the system for the install.
func command(name string, args ...string) error {
	out, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

// replaceFile writes a file that only root can change, without a moment in which it is
// there in part.
func replaceFile(path string, mode fs.FileMode, from io.Reader) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(path), ".new-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	_, err = io.Copy(f, from)
	if err = errors.Join(err, f.Chmod(mode), f.Close()); err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

// owner is the user who ran sudo.
func owner() (uint32, error) {
	if os.Geteuid() != 0 {
		return 0, errors.New("run this with sudo")
	}
	n, err := strconv.ParseUint(os.Getenv("SUDO_UID"), 10, 32)
	if err != nil || n == 0 {
		return 0, errors.New("run this with sudo from your own account, not as root")
	}
	return uint32(n), nil
}

// InstallHelper sets up the account and the helper for the user who ran sudo. Again, it
// puts this version in place and adds the user.
func InstallHelper(id Identity) error {
	user, err := owner()
	if err != nil {
		return err
	}
	uid, found, err := lookupUser(HelperUser)
	if err != nil {
		return err
	}
	if !found {
		if err := createUser(); err != nil {
			return err
		}
		if uid, found, err = lookupUser(HelperUser); err != nil || !found {
			return fmt.Errorf("the account %s was not created: %w", HelperUser, err)
		}
	}
	if err := sound(id, uid, user); err != nil {
		return fmt.Errorf("the account %s can't be used: %w", HelperUser, err)
	}
	c, err := readHelperConfig(helperConfigFile, 0)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	if !slices.Contains(c.Owners, user) {
		c.Owners = append(c.Owners, user)
	}
	b, err := json.Marshal(c)
	if err != nil {
		return err
	}
	if err := replaceFile(helperConfigFile, 0o644, strings.NewReader(string(b)+"\n")); err != nil {
		return err
	}
	// A copy: the program itself may be where the user, or an update, can change it.
	program, err := os.Executable()
	if err != nil {
		return err
	}
	from, err := os.Open(program)
	if err != nil {
		return err
	}
	defer from.Close()
	if err := replaceFile(helperProgram, 0o755, from); err != nil {
		return err
	}
	return startService(uid)
}

// UninstallHelper takes the helper away. The account stays, as it may have files.
func UninstallHelper() error {
	if _, err := owner(); err != nil {
		return err
	}
	err := stopService()
	for _, path := range []string{helperProgram, helperConfigFile} {
		if e := os.Remove(path); e != nil && !errors.Is(e, fs.ErrNotExist) {
			err = errors.Join(err, e)
		}
	}
	return err
}
