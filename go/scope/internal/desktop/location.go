// SPDX-License-Identifier: Apache-2.0

package desktop

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"

	"github.com/Work-Fort/Scope/go/scope/internal/desktop/internal/kit"
)

const (
	locationFile = "last-location.json"
	// maxLocation bounds the stored JSON, so that a bad caller can't fill the disk.
	maxLocation = 64 << 10
)

// readLocation is the shell's last location, nil when there is none. Only the
// page knows what is in it, and checks it.
func readLocation(dir string) json.RawMessage {
	f, err := os.Open(filepath.Join(dir, locationFile))
	if err != nil {
		return nil
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxLocation+1))
	if err != nil || len(data) > maxLocation || !isObject(data) {
		return nil
	}
	return data
}

func writeLocation(dir string, value json.RawMessage) error {
	if !isObject(value) {
		return errors.New("last location must be a JSON object")
	}
	var b bytes.Buffer
	if err := json.Compact(&b, value); err != nil {
		return err
	}
	if b.Len() > maxLocation {
		return errors.New("last location is too large")
	}
	return kit.WriteFile(filepath.Join(dir, locationFile), b.Bytes())
}

func isObject(data []byte) bool {
	return json.Valid(data) && bytes.HasPrefix(bytes.TrimSpace(data), []byte("{"))
}
