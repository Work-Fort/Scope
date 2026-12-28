// SPDX-License-Identifier: Apache-2.0

package hardwarekey

import (
	"encoding/hex"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
)

// Entry is what a [Journal] knows about a request.
type Entry int

const (
	NoEntry Entry = iota
	// Dispatched: the key was asked, and nothing is known about the result.
	Dispatched
	// Done: the service has the result.
	Done
)

// Journal remembers which requests the key was asked for, so that none runs twice.
// It holds no secret and no result.
type Journal interface {
	Read(RequestID) (Entry, error)
	// Dispatch records that the key is about to be asked. It has to be on disk when
	// this returns, and has to fail if there is an entry already.
	Dispatch(RequestID) error
	Done(RequestID) error
	// Clear: the key certainly didn't act, or its result was thrown away unused.
	Clear(RequestID) error
}

// FileJournal is one small file per request, in a folder of the app.
type FileJournal struct{ folder string }

func OpenFileJournal(folder string) (*FileJournal, error) {
	if err := os.MkdirAll(folder, 0o700); err != nil {
		return nil, ErrStorage
	}
	return &FileJournal{folder}, nil
}

// path is in hex, because some file systems don't tell upper and lower case apart.
func (j *FileJournal) path(id RequestID, kind string) string {
	return filepath.Join(j.folder, hex.EncodeToString([]byte(id.id))+"."+kind)
}

func (j *FileJournal) create(path string) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = f.WriteString("1\n")
	if err := errors.Join(err, f.Sync(), f.Close()); err != nil {
		return err
	}
	return j.syncFolder()
}

func (j *FileJournal) syncFolder() error {
	if runtime.GOOS == "windows" { // which can't
		return nil
	}
	f, err := os.Open(j.folder)
	if err != nil {
		return err
	}
	return errors.Join(f.Sync(), f.Close())
}

func (j *FileJournal) Read(id RequestID) (Entry, error) {
	for _, x := range []struct {
		kind  string
		entry Entry
	}{{"done", Done}, {"dispatched", Dispatched}} {
		_, err := os.Lstat(j.path(id, x.kind))
		if err == nil {
			return x.entry, nil
		}
		if !errors.Is(err, fs.ErrNotExist) {
			return NoEntry, ErrStorage
		}
	}
	return NoEntry, nil
}

func (j *FileJournal) Dispatch(id RequestID) error {
	entry, err := j.Read(id)
	if err != nil {
		return err
	}
	if entry != NoEntry {
		return ErrOutcomeUnknown
	}
	err = j.create(j.path(id, "dispatched"))
	if errors.Is(err, fs.ErrExist) {
		return ErrOutcomeUnknown
	}
	if err != nil {
		return ErrStorage
	}
	return nil
}

func (j *FileJournal) Done(id RequestID) error {
	if err := j.create(j.path(id, "done")); err != nil && !errors.Is(err, fs.ErrExist) {
		return ErrStorage
	}
	return nil
}

func (j *FileJournal) Clear(id RequestID) error {
	if err := os.Remove(j.path(id, "dispatched")); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return ErrStorage
	}
	if j.syncFolder() != nil {
		return ErrStorage
	}
	return nil
}
