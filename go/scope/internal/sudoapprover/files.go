// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"golang.org/x/sys/unix"
)

// securePath is where commands without a slash are looked up, and the PATH they run with.
const securePath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

// cause is an error without the call and the path that Go puts in front of it.
func cause(err error) error {
	var path *fs.PathError
	var link *os.LinkError
	var call *os.SyscallError
	switch {
	case errors.As(err, &path):
		return path.Err
	case errors.As(err, &link):
		return link.Err
	case errors.As(err, &call):
		return call.Err
	}
	return err
}

func at(path string, err error) error { return fmt.Errorf("%s: %w", path, cause(err)) }

func missing(err error) bool { return errors.Is(err, fs.ErrNotExist) }

func retry(call func() error) error {
	for {
		if err := call(); err != unix.EINTR {
			return err
		}
	}
}

func lstat(path string) (m unix.Stat_t, err error) {
	err = retry(func() error { return unix.Lstat(path, &m) })
	return m, err
}

func stat(path string) (m unix.Stat_t, err error) {
	err = retry(func() error { return unix.Stat(path, &m) })
	return m, err
}

func fstat(f *os.File) (m unix.Stat_t, err error) {
	err = retry(func() error { return unix.Fstat(int(f.Fd()), &m) })
	return m, err
}

func isDir(m unix.Stat_t) bool  { return m.Mode&unix.S_IFMT == unix.S_IFDIR }
func isFile(m unix.Stat_t) bool { return m.Mode&unix.S_IFMT == unix.S_IFREG }
func isLink(m unix.Stat_t) bool { return m.Mode&unix.S_IFMT == unix.S_IFLNK }

func exists(path string) bool { _, err := stat(path); return err == nil }

// join is name seen from the folder dir, exactly as written. filepath.Join would drop a
// folder in front of "..", which may be a symlink, and take an absolute name for a
// relative one.
func join(dir, name string) string {
	if strings.HasPrefix(name, "/") {
		return name
	}
	return strings.TrimSuffix(dir, "/") + "/" + name
}

// within: path is root or below it. Both have no symlinks, "." or "..".
func within(path, root string) bool {
	return path == root || root == "/" || strings.HasPrefix(path, root+"/")
}

// canonical is the path without symlinks. All of it must exist.
func canonical(path string) (string, error) {
	if path == "" {
		return "", unix.ENOENT
	}
	if strings.ContainsRune(path, 0) {
		return "", unix.EINVAL
	}
	if !strings.HasPrefix(path, "/") {
		dir, err := os.Getwd()
		if err != nil {
			return "", cause(err)
		}
		path = join(dir, path)
	}
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", cause(err)
	}
	return real, nil
}

// onlyChangeableBy fails when anyone but root (or trusted) could change what path, one
// without symlinks, refers to: every part of it must belong to them and not be writable by
// others. A sticky directory such as /tmp may be, because others can't rename or remove
// what isn't theirs in it.
func onlyChangeableBy(path string, trusted uint32) error {
	for part := path; ; part = filepath.Dir(part) {
		m, err := lstat(part)
		if err != nil {
			return at(part, err)
		}
		if isLink(m) {
			return fmt.Errorf("%s is a symlink", part)
		}
		if m.Uid != 0 && m.Uid != trusted {
			return fmt.Errorf("%s doesn't belong to root", part)
		}
		sticky := isDir(m) && m.Mode&unix.S_ISVTX != 0 && part != path
		if m.Mode&0o022 != 0 && !sticky {
			return fmt.Errorf("%s is writable by others", part)
		}
		if part == "/" || part == "." {
			return nil
		}
	}
}

// trustedPath resolves the symlinks of path and fails when anyone but root could change the
// result, or make path lead elsewhere.
func trustedPath(path string, trusted uint32) (string, error) {
	if !strings.HasPrefix(path, "/") {
		return "", fmt.Errorf("%s is not an absolute path", path)
	}
	real, err := canonical(path)
	if err != nil {
		return "", at(path, err)
	}
	if err := onlyChangeableBy(real, trusted); err != nil {
		return "", err
	}
	if othersCan(path, trusted) != "" {
		return "", fmt.Errorf("others can point a symlink on the way to %s elsewhere", path)
	}
	return real, nil
}

// parts are the names in path, the last one first.
func parts(path string) []string {
	names := slices.DeleteFunc(strings.Split(path, "/"), func(n string) bool { return n == "" || n == "." })
	slices.Reverse(names)
	return names
}

// follow follows path, an absolute one, and shows visit every place on the way, symlinks
// included. What doesn't exist is taken as written. It returns where the path ends; not ok
// when that can't be known: a link such as /proc/self/cwd leads elsewhere for each process.
func follow(path string, visit func(string)) (end string, ok bool) {
	here := "/" // Has no symlinks.
	rest := parts(path)
	links := 0
	for len(rest) > 0 {
		name := rest[len(rest)-1]
		rest = rest[:len(rest)-1]
		if name == ".." {
			here = filepath.Dir(here)
			continue
		}
		next := join(here, name)
		visit(next)
		if m, err := lstat(next); err != nil || !isLink(m) {
			here = next
			continue
		}
		links++
		if links > 40 || ofAProcess(here) {
			return "", false
		}
		target, err := os.Readlink(next)
		if err != nil {
			return "", false
		}
		if strings.HasPrefix(target, "/") {
			here = "/"
		}
		rest = append(rest, parts(target)...)
	}
	return here, true
}

// ofAProcess: the folder is /proc/<pid> or in it.
func ofAProcess(dir string) bool {
	rest, ok := strings.CutPrefix(dir, "/proc/")
	pid, _, _ := strings.Cut(rest, "/")
	return ok && pid != "" && strings.Trim(pid, "0123456789") == ""
}

const (
	changed = "changed"
	created = "created"
)

// othersCan says how others could still change what path, an absolute one, refers to:
// changed, or created when it doesn't exist yet. "": they can't. Every symlink on the way
// counts too, because others may be able to point it elsewhere.
func othersCan(path string, trusted uint32) string {
	unsafeDir := func(dir string) bool { return onlyChangeableBy(dir, trusted) != nil }
	here := "/" // Has no symlinks and exists.
	rest := parts(path)
	links := 0
	for len(rest) > 0 {
		name := rest[len(rest)-1]
		rest = rest[:len(rest)-1]
		if name == ".." {
			// Others could replace this folder with a symlink.
			if unsafeDir(here) {
				return changed
			}
			here = filepath.Dir(here)
			continue
		}
		next := join(here, name)
		m, err := lstat(next)
		if err != nil {
			// ".." after a missing folder: where it leads isn't known yet.
			if slices.Contains(rest, "..") || unsafeDir(here) {
				return created
			}
			return ""
		}
		if !isLink(m) {
			here = next
			continue
		}
		links++
		foreign := func(m unix.Stat_t) bool { return m.Uid != 0 && m.Uid != trusted }
		// In a sticky folder only its owner can replace a link of ours.
		folder := here
		if d, err := stat(here); err == nil && d.Mode&unix.S_ISVTX != 0 && !foreign(d) {
			folder = filepath.Dir(here)
		}
		if foreign(m) || links > 40 || unsafeDir(folder) {
			return changed
		}
		target, err := os.Readlink(next)
		if err != nil {
			return changed
		}
		if strings.HasPrefix(target, "/") {
			here = "/"
		}
		rest = append(rest, parts(target)...)
	}
	if unsafeDir(here) {
		return changed
	}
	return ""
}

func sha(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// randomID is 128 random bits as hex, from the kernel.
func randomID() string {
	var b [16]byte
	_, _ = rand.Read(b[:]) // Never fails: it ends the process instead.
	return hex.EncodeToString(b[:])
}

// openNoWait opens a file for reading. Nonblocking, so that a FIFO can't hold the service up.
func openNoWait(path string, flags int) (*os.File, error) {
	var fd int
	err := retry(func() (err error) {
		fd, err = unix.Open(path, unix.O_RDONLY|unix.O_CLOEXEC|unix.O_NONBLOCK|flags, 0)
		return err
	})
	if err != nil {
		return nil, err
	}
	// Else Go would have its poller wait for what isn't a regular file.
	if err := unix.SetNonblock(fd, false); err != nil {
		unix.Close(fd)
		return nil, err
	}
	return os.NewFile(uintptr(fd), path), nil
}

// hashFile is the SHA-256 of a regular file.
func hashFile(path string) (string, error) {
	f, err := openNoWait(path, unix.O_NOFOLLOW)
	if err != nil {
		return "", at(path, err)
	}
	defer f.Close()
	m, err := fstat(f)
	if err != nil {
		return "", at(path, err)
	}
	if !isFile(m) {
		return "", fmt.Errorf("%s is not a regular file", path)
	}
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", at(path, err)
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// findProgram finds the program name as a shell with securePath in cwd would. The result
// still contains symlinks.
func findProgram(name, cwd string) (string, error) {
	if name == "" {
		return "", errors.New("the command is empty")
	}
	if strings.Contains(name, "/") {
		return join(cwd, name), nil
	}
	for dir := range strings.SplitSeq(securePath, ":") {
		path := join(dir, name)
		if m, err := stat(path); err == nil && isFile(m) && m.Mode&0o111 != 0 {
			return path, nil
		}
	}
	return "", fmt.Errorf("%s: command not found in %s", name, securePath)
}

func syncDir(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

// writeAtomic writes a file so that after a crash there is either the old or the new one.
func writeAtomic(path string, data []byte, mode os.FileMode) error {
	tmp := strings.TrimSuffix(path, filepath.Ext(path)) + ".tmp"
	if err := os.Remove(tmp); err != nil && !missing(err) {
		return err
	}
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL|unix.O_NOFOLLOW, mode)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err == nil {
		err = f.Sync()
	}
	if closed := f.Close(); err == nil {
		err = closed
	}
	if err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return err
	}
	return syncDir(filepath.Dir(path))
}

// privateFolder makes a folder in the state folder that only root can look into, and
// returns its path without symlinks.
func privateFolder(path string, trusted uint32) (string, error) {
	if err := os.MkdirAll(path, 0o700); err != nil {
		return "", at(path, err)
	}
	real, err := canonical(path)
	if err != nil {
		return "", at(path, err)
	}
	return real, onlyChangeableBy(real, trusted)
}

func readLink(path string) (string, bool) {
	target, err := os.Readlink(path)
	return target, err == nil
}
