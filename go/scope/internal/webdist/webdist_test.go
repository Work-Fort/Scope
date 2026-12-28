// SPDX-License-Identifier: Apache-2.0

package webdist

import (
	"bytes"
	"io/fs"
	"os"
	"path/filepath"
	"testing"
)

// TestTheShellIsTheBuild: a release program has every file of web/shell/dist, unchanged.
func TestTheShellIsTheBuild(t *testing.T) {
	if FS() == nil {
		t.Skip("built without embed_web")
	}
	const build = "../../../../web/shell/dist"
	files := 0
	err := fs.WalkDir(os.DirFS(build), ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		files++
		want, err := os.ReadFile(filepath.Join(build, name))
		if err != nil {
			return err
		}
		if got, err := fs.ReadFile(FS(), name); err != nil || !bytes.Equal(got, want) {
			t.Errorf("%s differs (%v)", name, err)
		}
		return nil
	})
	if err != nil || files < 3 {
		t.Fatal(files, err)
	}
}
