// SPDX-License-Identifier: Apache-2.0

// Package webdist is the web shell's build (web/shell/dist) inside a release program.
//
// Release builds have the tag embed_web, and .mise/tasks/build/go-web puts a copy of the
// build into dist first: Go can't embed files from outside the module. Without the tag
// there is no shell in the program, and FS gives nil.
package webdist

import "io/fs"

// FS is the shell, or nil in a program built without it.
func FS() fs.FS { return embedded }
