// SPDX-License-Identifier: Apache-2.0

//go:build embed_web

package webdist

import (
	"embed"
	"io/fs"
)

// index.html is named so that a build without the shell fails.
//
//go:embed all:dist dist/index.html dist/sudo-approval.html
var files embed.FS

var embedded = func() fs.FS {
	dist, err := fs.Sub(files, "dist")
	if err != nil {
		panic(err) // the name is right
	}
	return dist
}()
