// SPDX-License-Identifier: Apache-2.0

//go:build linux

package sudoapprover

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"

	"golang.org/x/sys/unix"
)

// Folders that a job uses as a whole, such as a checkout. Only root may be able to change
// anything in them. One hash over everything shows whether root did between the preview and
// the approved run.

// checkFolders fails when anyone but root can change something in one of the folders.
func checkFolders(folders []string, trusted uint32) error {
	_, err := walkAll(folders, trusted, false)
	return err
}

// hashFolders does the same, and returns the SHA-256 of each folder: of the paths, types,
// modes, link targets and contents in it. This reads every file, so hold no lock.
func hashFolders(folders []string, trusted uint32) (map[string]string, error) {
	return walkAll(folders, trusted, true)
}

// resolveFolder is the folder itself, with its symlinks resolved.
func resolveFolder(folder string, trusted uint32) (string, error) {
	real, err := trustedPath(folder, trusted)
	if err != nil {
		return "", onlyRoot(err)
	}
	if m, err := stat(real); err != nil || !isDir(m) {
		return "", fmt.Errorf("%s is not a folder", folder)
	}
	return real, nil
}

func onlyRoot(err error) error {
	return fmt.Errorf("only root may be able to change what a job uses, but %w", err)
}

func walkAll(folders []string, trusted uint32, contents bool) (map[string]string, error) {
	all := map[string]string{}
	for _, f := range folders {
		real, err := resolveFolder(f, trusted)
		if err != nil {
			return nil, err
		}
		all[f] = real
	}
	hashes := map[string]string{}
	for _, f := range folders {
		sum, err := walk(all[f], slices.Collect(maps.Values(all)), trusted, contents)
		if err != nil {
			return nil, err
		}
		hashes[f] = sum
	}
	return hashes, nil
}

func walk(folder string, all []string, trusted uint32, contents bool) (string, error) {
	h := sha256.New()
	// With its length, so that nothing can pass for the start of the next part.
	add := func(part []byte) {
		h.Write(binary.LittleEndian.AppendUint64(nil, uint64(len(part))))
		h.Write(part)
	}
	left := []string{folder}
	for len(left) > 0 {
		path := left[len(left)-1]
		left = left[:len(left)-1]
		m, err := lstat(path)
		if err != nil {
			return "", at(path, err)
		}
		if m.Uid != 0 && m.Uid != trusted {
			return "", onlyRoot(fmt.Errorf("%s doesn't belong to root", path))
		}
		// A symlink's own mode means nothing.
		if !isLink(m) && m.Mode&0o022 != 0 {
			return "", onlyRoot(fmt.Errorf("%s is writable by others", path))
		}
		add([]byte(strings.TrimPrefix(strings.TrimPrefix(path, folder), "/")))
		// The type is a part of the mode.
		add(binary.LittleEndian.AppendUint32(nil, m.Mode))
		switch m.Mode & unix.S_IFMT {
		case unix.S_IFDIR:
			entries, err := os.ReadDir(path)
			if err != nil {
				return "", at(path, err)
			}
			// They come sorted by name, and the last one is next.
			for _, e := range slices.Backward(entries) {
				left = append(left, join(path, e.Name()))
			}
		case unix.S_IFREG:
			if contents {
				sum, err := hashFile(path)
				if err != nil {
					return "", err
				}
				add([]byte(sum))
			}
		case unix.S_IFLNK:
			target, err := os.Readlink(path)
			if err != nil {
				return "", at(path, err)
			}
			real, err := trustedPath(path, trusted)
			if err != nil {
				return "", onlyRoot(err)
			}
			add([]byte(target))
			add([]byte(real))
			// What is in one of the folders is looked at there.
			if slices.ContainsFunc(all, func(f string) bool { return within(real, f) }) {
				continue
			}
			if m, err := stat(real); err != nil || !isFile(m) {
				return "", fmt.Errorf("%s leads to %s, which is not a file: list that folder in folders too", path, real)
			}
			if contents {
				sum, err := hashFile(real)
				if err != nil {
					return "", err
				}
				add([]byte(sum))
			}
		default:
			return "", fmt.Errorf("%s is neither a file, a folder nor a symlink", path)
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
