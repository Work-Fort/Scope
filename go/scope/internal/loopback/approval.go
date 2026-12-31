// SPDX-License-Identifier: Apache-2.0

package loopback

import (
	"io/fs"
	"net/http"
	"path"
	"strings"
)

// ApprovalPage serves page, an approval window's own one of the shell's build, at "/", and the
// scripts and styles it is made of. It has no route to a fort, and nothing that a
// fort's service sent is ever in it.
func ApprovalPage(web fs.FS, page string) http.Handler {
	files := http.FileServerFS(web)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch p := r.URL.Path; {
		case p != path.Clean(p):
			http.NotFound(w, r)
		case r.Method != http.MethodGet && r.Method != http.MethodHead:
			w.WriteHeader(http.StatusMethodNotAllowed)
		case p == "/":
			http.ServeFileFS(w, r, web, page)
		case strings.HasPrefix(p, "/assets/") && !strings.HasSuffix(p, "/"), p == "/remoteEntry.js":
			files.ServeHTTP(w, r)
		default:
			http.NotFound(w, r)
		}
	})
}
