// SPDX-License-Identifier: Apache-2.0

//go:build desktop && embed_web

package webview

import (
	"embed"
	"io/fs"
)

//go:embed extension/dist/no_mpris.so extension/dist/crash_report.so
var extensionFiles embed.FS

var builtExtensions = func() fs.FS {
	dist, err := fs.Sub(extensionFiles, "extension/dist")
	if err != nil {
		panic(err) // the name is right
	}
	return dist
}()
