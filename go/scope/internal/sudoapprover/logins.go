// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Whether somebody could use an account directly: with a password, an SSH key, or by
// changing its home folder. The account that prepares a job says what an admin gets to see,
// so only this service and root may use it. Whatever can't be found out counts as a problem.

const maxKeys = 1024 * 1024

// loginSources is where this machine keeps its accounts and its SSH server.
type loginSources struct {
	passwd, shadow string
	sshd           []string // The places an SSH server may be in.
	trusted        uint32   // Who may be able to change the SSH server: root.
}

func systemSources() loginSources {
	from := loginSources{passwd: "/etc/passwd", shadow: "/etc/shadow"}
	for dir := range strings.SplitSeq(securePath, ":") {
		from.sshd = append(from.sshd, join(dir, "sshd"))
	}
	return from
}

// loginProblems is everything wrong, one text each. Empty: nobody but root can use the
// account.
func loginProblems(a Account, from loginSources) (found []string) {
	home, err := localHome(a, from)
	if err != nil {
		// Its password and home are elsewhere, so nothing else can be told.
		return []string{err.Error()}
	}
	if err := passwordLocked(a, from); err != nil {
		found = append(found, err.Error())
	}
	// Being able to create a missing one counts as well.
	if how := othersCan(home, a.UID); how != "" {
		found = append(found, fmt.Sprintf("its home folder %s can be %s by others", home, how))
	}
	for _, sshd := range from.sshd {
		if !exists(sshd) {
			continue
		}
		_, err := trustedPath(sshd, from.trusted)
		if err == nil {
			var settings string
			if settings, err = sshSettings(sshd, a.Name); err == nil {
				err = noSSHKeys(a, home, settings)
			}
		}
		if err != nil {
			found = append(found, err.Error())
		}
		break
	}
	return found
}

// readLines are the lines of a text file.
func readLines(path string) ([]string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, at(path, err)
	}
	if !utf8.Valid(b) {
		return nil, fmt.Errorf("%s: not valid UTF-8", path)
	}
	return strings.Split(strings.TrimSuffix(string(b), "\n"), "\n"), nil
}

// localHome is the home folder of an account that this machine itself keeps.
func localHome(a Account, from loginSources) (string, error) {
	lines, err := readLines(from.passwd)
	if err != nil {
		return "", err
	}
	uid := strconv.FormatUint(uint64(a.UID), 10)
	home, found := "", false
	for _, line := range lines {
		f := strings.Split(line, ":")
		named := f[0] == a.Name
		if !named && (len(f) < 3 || f[2] != uid) {
			continue
		}
		if !named || found {
			return "", fmt.Errorf("%s has another entry for it: %s", from.passwd, f[0])
		}
		if len(f) != 7 || f[2] != uid {
			return "", fmt.Errorf("its entry in %s isn't the account in use", from.passwd)
		}
		home, found = f[5], true
	}
	if !found {
		return "", fmt.Errorf("it isn't in %s: whoever manages it elsewhere could log in as it", from.passwd)
	}
	if !strings.HasPrefix(home, "/") {
		return "", fmt.Errorf("its home folder in %s isn't an absolute path", from.passwd)
	}
	return home, nil
}

// passwordLocked fails unless the account's password is locked.
func passwordLocked(a Account, from loginSources) error {
	hash, there := "", false
	read := func(path string) error {
		lines, err := readLines(path)
		there = false
		for _, line := range lines {
			if name, rest, _ := strings.Cut(line, ":"); name == a.Name {
				hash, _, _ = strings.Cut(rest, ":")
				there = true
				break
			}
		}
		return err
	}
	if err := read(from.passwd); err != nil {
		return err
	}
	if there && hash == "x" {
		if err := read(from.shadow); err != nil {
			return err
		}
	}
	switch {
	case !there:
		return fmt.Errorf("it isn't in %s", from.shadow)
	case strings.HasPrefix(hash, "!"), strings.HasPrefix(hash, "*"):
		return nil
	case hash == "":
		return errors.New("it needs no password: lock it with usermod -L")
	}
	return errors.New("it has a password: lock it with usermod -L")
}

// systemCommand is a program of the system, run with a clean environment.
func systemCommand(program string, args ...string) *exec.Cmd {
	c := exec.Command(program, args...)
	c.Env = []string{"PATH=" + securePath, "LC_ALL=C"}
	return c
}

// sshSettings is what the SSH server would use for this account, as sshd -T prints it.
func sshSettings(sshd, name string) (string, error) {
	failed := func(why string) error {
		return fmt.Errorf("whether it has SSH keys can't be found out: %s -T: %s", sshd, strings.TrimSpace(why))
	}
	// Only the user: where the answer depends on the client's address too, sshd says so and
	// fails.
	c := systemCommand(sshd, "-T", "-C", "user="+name)
	var errs bytes.Buffer
	c.Stderr = &errs
	out, err := c.Output()
	var exit *exec.ExitError
	switch {
	case errors.As(err, &exit):
		return "", failed(errs.String())
	case err != nil:
		return "", failed(err.Error())
	case !utf8.Valid(out):
		return "", failed("not valid UTF-8")
	}
	return string(out), nil
}

// noSSHKeys fails when the account has SSH keys, or may have some elsewhere.
func noSSHKeys(a Account, home, settings string) error {
	const unknown = "whether it has SSH keys can't be found out: "
	setting := func(name string) string {
		for line := range strings.Lines(settings) {
			if key, value, ok := strings.Cut(strings.TrimSpace(line), " "); ok && strings.EqualFold(key, name) {
				return strings.TrimSpace(value)
			}
		}
		return ""
	}
	files := setting("authorizedkeysfile")
	if files == "" {
		return errors.New(unknown + "sshd -T names no file for them")
	}
	if strings.ContainsAny(files, `"\`) {
		return errors.New(unknown + "AuthorizedKeysFile is " + files)
	}
	for _, file := range strings.Fields(files) {
		if file == "none" {
			continue
		}
		name, err := expandKeysFile(file, a, home)
		if err != nil {
			return err
		}
		path := join(home, name)
		has, err := hasKeys(path)
		if err != nil {
			return fmt.Errorf("%s%s: %w", unknown, path, cause(err))
		}
		if has {
			return fmt.Errorf("it has SSH keys in %s", path)
		}
	}
	if setting("pubkeyauthentication") == "no" {
		return nil
	}
	// These accept keys that are in no file here.
	for _, option := range []string{"AuthorizedKeysCommand", "TrustedUserCAKeys"} {
		if v := setting(option); v != "" && v != "none" {
			return fmt.Errorf("sshd may accept a key for it through %s: set PubkeyAuthentication no for it, in a Match User block of sshd_config", option)
		}
	}
	return nil
}

// expandKeysFile fills in the tokens of AuthorizedKeysFile.
func expandKeysFile(file string, a Account, home string) (string, error) {
	var path strings.Builder
	for i := 0; i < len(file); i++ {
		if file[i] != '%' {
			path.WriteByte(file[i])
			continue
		}
		i++
		token := byte(0)
		if i < len(file) {
			token = file[i]
		}
		switch token {
		case '%':
			path.WriteByte('%')
		case 'h':
			path.WriteString(home)
		case 'u':
			path.WriteString(a.Name)
		case 'U':
			path.WriteString(strconv.FormatUint(uint64(a.UID), 10))
		default:
			return "", errors.New("whether it has SSH keys can't be found out: AuthorizedKeysFile has " + file)
		}
	}
	return path.String(), nil
}

func hasKeys(path string) (bool, error) {
	// The account may have put a FIFO there.
	f, err := openNoWait(path, 0)
	if missing(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer f.Close()
	m, err := fstat(f)
	if err != nil {
		return false, err
	}
	if !isFile(m) {
		return false, errors.New("not a regular file")
	}
	data, err := io.ReadAll(io.LimitReader(f, maxKeys+1))
	if err != nil {
		return false, err
	}
	for line := range bytes.Lines(data) {
		if line = bytes.TrimSpace(line); len(line) > 0 && line[0] != '#' {
			return true, nil
		}
	}
	return len(data) > maxKeys, nil
}
