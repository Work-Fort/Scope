// SPDX-License-Identifier: Apache-2.0

//go:build desktop && !embed_web

package webview

import "io/fs"

var builtExtensions fs.FS
