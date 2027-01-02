// SPDX-License-Identifier: Apache-2.0

package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io/fs"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// shellPreferences are the shell's own settings of the caller, who has the same ones in
// every browser. The page keeps none of them itself.
func (s *Server) shellPreferences(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodPatch {
		who, ok := s.changer(w, r)
		if !ok {
			return
		}
		var body struct {
			Changes map[string]*string `json:"changes"`
		}
		if !readJSON(w, r, &body) {
			return
		}
		if err := domain.CheckShellPreferences(body.Changes); err != nil {
			http.Error(w, err.Error(), http.StatusRequestEntityTooLarge)
			return
		}
		if err := s.store.ForOwner(who.Owner).UpdateShellPreferences(r.Context(), body.Changes); err != nil {
			s.fail(w, err)
		}
		return
	}
	who, ok := s.caller(w, r)
	if !ok {
		return
	}
	p, err := s.store.ForOwner(who.Owner).ShellPreferences(r.Context())
	if err != nil {
		s.fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"preferences": p})
}

// lookLimit: a page waits no longer than this for its user's look. Without it, the page
// starts with the default one.
const lookLimit = time.Second

// look is what the first paint of the caller's page needs: the colour scheme and the
// preset, each "" for the default.
func (s *Server) look(r *http.Request) (scheme, preset string) {
	ctx, cancel := context.WithTimeout(r.Context(), lookLimit)
	defer cancel()
	found := make(chan map[string]string, 1)
	header := r.Header.Clone()
	// On its own, as asking for the session may go on for longer than ctx.
	go func() {
		owner := domain.Owner{Fort: s.main()}
		if !s.App {
			who, err := s.Auth.Session(ctx, owner.Fort, header)
			if err != nil || who.Owner.Local() {
				found <- nil
				return
			}
			owner = who.Owner
		}
		p, err := s.store.ForOwner(owner).ShellPreferences(ctx)
		if err != nil {
			s.log().Warn("the page starts with the default look", "error", err)
		}
		found <- p
	}()
	var p map[string]string
	select {
	case p = <-found:
	case <-ctx.Done():
		return "", ""
	}
	if p["wf-theme"] == "light" {
		scheme = "light"
	}
	var theme struct {
		Theme string `json:"theme"`
	}
	if json.Unmarshal([]byte(p["wf-void-theme"]), &theme) == nil && presetName.MatchString(theme.Theme) {
		preset = theme.Theme
	}
	return scheme, preset
}

var (
	// presetName is all that gets into the page: nothing that HTML reads as its own.
	presetName = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)
	htmlTag    = regexp.MustCompile(`<html\b[^>]*>`)
	schemeAttr = regexp.MustCompile(` data-theme="[^"]*"`)
	presetAttr = regexp.MustCompile(` data-void-theme="[^"]*"`)
)

// withLook is the page index with the look in its html element, so that the first frame
// has it before any script runs.
func withLook(index []byte, scheme, preset string) []byte {
	at := htmlTag.FindIndex(index)
	if at == nil {
		return index
	}
	tag := index[at[0]:at[1]]
	if scheme != "" {
		tag = schemeAttr.ReplaceAll(tag, []byte(` data-theme="`+scheme+`"`))
	}
	if preset != "" {
		tag = presetAttr.ReplaceAll(tag, []byte(` data-void-theme="`+preset+`"`))
	}
	return bytes.Join([][]byte{index[:at[0]], tag, index[at[1]:]}, nil)
}

// index answers with the shell's page, in the caller's look.
func (s *Server) index(w http.ResponseWriter, r *http.Request, status int) {
	page, err := fs.ReadFile(s.Web, "index.html")
	if err != nil {
		http.NotFound(w, r)
		return
	}
	scheme, preset := s.look(r)
	page = withLook(page, scheme, preset)
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("Content-Length", strconv.Itoa(len(page)))
	h.Set("Cache-Control", "private, no-cache") // it is this user's, as they look now
	w.WriteHeader(status)
	if r.Method != http.MethodHead {
		w.Write(page)
	}
}
