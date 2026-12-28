// SPDX-License-Identifier: Apache-2.0

//go:build !embed_web

package webdist

import "io/fs"

var embedded fs.FS
