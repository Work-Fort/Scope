// SPDX-License-Identifier: Apache-2.0

//go:build embed_web

package webdist

import (
	"embed"
	"io/fs"
)

// The files are named so that a build without the shell or the notices fails.
//
//go:embed all:dist dist/index.html dist/sudo-approval.html dist/new-browser.html dist/browser-request.html dist/share-files.html dist/printer.html dist/shells.html dist/enroll-computer.html dist/restart-notice.html dist/THIRD-PARTY-NOTICES.txt
var files embed.FS

var embedded = func() fs.FS {
	dist, err := fs.Sub(files, "dist")
	if err != nil {
		panic(err) // the name is right
	}
	return dist
}()
