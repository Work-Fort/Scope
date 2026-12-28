// SPDX-License-Identifier: Apache-2.0

//go:build desktop

package webview

import (
	"bytes"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// Two extensions run in each web process (extension/): one keeps WorkFort off the
// desktop's media controls, which WebKit has no setting for (#scope#937), one writes a
// stack when the process aborts. WebKit takes a folder and loads all in it.

// webExtensions gives that folder, or "" in a program that was built without them.
var webExtensions = sync.OnceValues(func() (string, error) {
	if builtExtensions == nil {
		return "", nil
	}
	cache, err := os.UserCacheDir()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(cache, "com.workfort.app", "webkit-extensions")
	return dir, writeExtensions(dir, builtExtensions)
})

// writeExtensions makes dir hold just the .so files of from. Whoever can write there
// has code run in WorkFort's pages, so it must be the user's own and closed to others.
func writeExtensions(dir string, from fs.FS) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if info, err := os.Lstat(dir); err != nil || !info.IsDir() {
		return errors.Join(errors.New(dir+" is not a folder"), err)
	}
	if err := os.Chmod(dir, 0o700); err != nil { // fails for a folder of someone else
		return err
	}
	names, err := fs.Glob(from, "*.so")
	if err != nil || len(names) == 0 {
		return errors.Join(errors.New("the program has no extensions"), err)
	}
	keep := map[string]bool{}
	for _, name := range names {
		keep[name] = true
		data, err := fs.ReadFile(from, name)
		if err != nil {
			return err
		}
		target := filepath.Join(dir, name)
		if old, err := os.ReadFile(target); err == nil && bytes.Equal(old, data) {
			continue
		}
		// Moved into place: a WebKit that starts now never loads half a file.
		f, err := os.CreateTemp(dir, ".new-*")
		if err != nil {
			return err
		}
		_, err = f.Write(data)
		if err = errors.Join(err, f.Close()); err == nil {
			err = os.Rename(f.Name(), target)
		}
		if err != nil {
			os.Remove(f.Name())
			return err
		}
	}
	entries, err := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".so") && !keep[e.Name()] { // an older WorkFort's
			err = errors.Join(err, os.Remove(filepath.Join(dir, e.Name())))
		}
	}
	return err
}
