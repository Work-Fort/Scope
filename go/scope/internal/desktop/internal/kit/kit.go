// SPDX-License-Identifier: Apache-2.0

// Package kit is what the desktop packages share: arguments of a page's command
// and small state files.
package kit

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sync"
)

// Decode reads the arguments of a command into v; none are an empty object.
func Decode(args json.RawMessage, v any) error {
	if len(bytes.TrimSpace(args)) == 0 {
		return nil
	}
	if json.Unmarshal(args, v) != nil {
		return errors.New("invalid arguments")
	}
	return nil
}

// Pretty is JSON as the Rust app writes its state files.
func Pretty(v any) ([]byte, error) { return json.MarshalIndent(v, "", "  ") }

// Writers share the name of the temporary file.
var writing sync.Mutex

// WriteFile replaces the file at path; a crash leaves the old or the new one.
func WriteFile(path string, data []byte) error {
	writing.Lock()
	defer writing.Unlock()
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	os.Remove(tmp) // of a crash
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(data)
	if err = errors.Join(err, f.Sync(), f.Close()); err == nil {
		err = os.Rename(tmp, path)
	}
	if err != nil {
		os.Remove(tmp)
		return fmt.Errorf("replace %s: %w", filepath.Base(path), err)
	}
	if runtime.GOOS != "windows" {
		// Keeps the rename itself, where the file system can.
		if d, err := os.Open(dir); err == nil {
			d.Sync()
			d.Close()
		}
	}
	return nil
}
