// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sync"
)

func newID(prefix string) string {
	var b [16]byte
	rand.Read(b[:]) // never fails
	return prefix + hex.EncodeToString(b[:])
}

type approvedFile struct {
	grant   string
	path    string
	info    fs.FileInfo
	origins []string
}

// files are the files of this computer that the owner let an agent upload. The
// agent knows the opaque ID only. They are gone after a restart.
type files struct {
	mu   sync.Mutex
	byID map[string]approvedFile
}

func (f *files) register(grant, path string, addresses []string) (string, error) {
	list, err := origins(addresses)
	if err != nil {
		return "", err
	}
	if len(list) == 0 {
		return "", errors.New("a file needs a website that it may go to")
	}
	if path, err = filepath.Abs(path); err != nil {
		return "", err
	}
	// What the owner sees now is what is uploaded, not what a link leads to later.
	if path, err = filepath.EvalSymlinks(path); err != nil {
		return "", err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", fmt.Errorf("%s is not a file", path)
	}
	id := newID("bfile_")
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.byID == nil {
		f.byID = map[string]approvedFile{}
	}
	f.byID[id] = approvedFile{grant, path, info, list}
	return id, nil
}

// resolve is the only way from an ID to a path. What it refuses, it refuses with
// the same words, so that an ID can't be probed; only a changed file is told apart.
func (f *files) resolve(grant, id, origin string) (string, error) {
	f.mu.Lock()
	file, ok := f.byID[id]
	f.mu.Unlock()
	if !ok || file.grant != grant || origin == "" || !slices.Contains(file.origins, origin) {
		return "", &Error{Code: CodeFileNotApproved, Message: "the owner has not approved this file for this website", Origin: origin}
	}
	now, err := os.Lstat(file.path)
	if err != nil || !os.SameFile(now, file.info) || now.Size() != file.info.Size() || !now.ModTime().Equal(file.info.ModTime()) {
		return "", fail(CodeFileNotApproved, "the file has changed since the owner approved it")
	}
	return file.path, nil
}

func (f *files) forget(grant string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for id, file := range f.byID {
		if file.grant == grant {
			delete(f.byID, id)
		}
	}
}
