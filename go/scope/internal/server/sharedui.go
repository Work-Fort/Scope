// SPDX-License-Identifier: Apache-2.0

package server

import (
	"net/http"
	"regexp"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/httpx"
)

// sharedUIFile is one file of one build, as Proto's shared_ui.proto spells it: no
// dot segments, no escapes, no directories.
var sharedUIFile = regexp.MustCompile(`^/builds/[0-9a-f]{64}(/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$`)

// notDelivered is the header that says that the fort's own Pylon answered 404 for the
// manifest: it has no shared UI. The shell shows its compiled copy for that alone. A 404
// of Scope's, such as for a fort it can't look up, says nothing about a Pylon.
const notDelivered = "X-Scope-Shared-Ui"

// sharedUI serves /forts/{fort}/api/shared-ui{path}: the WorkFort UI that the fort's
// Pylon delivers, its manifest and the files of a build. They come from Pylon with
// the caller's token or not at all: never from a service, and never through a
// redirect, as this code runs in the shell's own page.
func (s *Server) sharedUI(w http.ResponseWriter, r *http.Request, fort, path string) *domain.ProxyError {
	accept, cache := "*/*", "private, max-age=31536000, immutable"
	if path == "/manifest" {
		accept, cache = "application/json", "no-store"
	}
	w.Header().Set("Cache-Control", "no-store") // for the refusals; Pylon's answers have their own
	if path != "/manifest" && !sharedUIFile.MatchString(path) {
		http.Error(w, "no such file", http.StatusNotFound)
		return nil
	}
	resp, perr := s.askFor(w, r, fort, accept, "/api/shared-ui"+path, "", nil, nil)
	if resp == nil {
		return perr
	}
	if resp.StatusCode/100 == 3 {
		resp.Body.Close()
		perr := &domain.ProxyError{Status: http.StatusBadGateway, Text: "the fort redirects its shared UI"}
		httpx.Refuse(w, perr.Status, perr.Text)
		return perr
	}
	if resp.StatusCode != http.StatusOK {
		cache = "no-store" // the build may be there after the next upgrade
	}
	resp.Header.Del(notDelivered) // Scope's to say, not Pylon's
	if path == "/manifest" && resp.StatusCode == http.StatusNotFound {
		resp.Header.Set(notDelivered, "not-delivered")
	}
	resp.Header.Set("Cache-Control", cache)
	resp.Header.Set("X-Content-Type-Options", "nosniff")
	httpx.Answer(w, resp)
	return nil
}
