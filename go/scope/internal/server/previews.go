// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/httpx"
)

// Live Design previews show a running server, such as a development server, in a frame
// of the page. In a browser that is an origin of Pylon's. The apps' WebViews get one from
// Options.Previews, which reads the preview through Pylon with the user's token.

const (
	maxPreviewAnswer = 64 << 10
	// frameWait is how long a page of the web server may wait to learn what it may frame.
	frameWait = 2 * time.Second
)

// previewState is the preview that an app's page shows.
type previewState struct {
	mu       sync.Mutex
	fort, id string
}

// dropPreview ends the preview of fort, or with "" of any.
func (s *Server) dropPreview(fort string) {
	if s.Previews == nil {
		return
	}
	s.preview.mu.Lock()
	defer s.preview.mu.Unlock()
	if s.preview.id != "" && (fort == "" || s.preview.fort == fort) {
		s.Previews.End(s.preview.id)
		s.preview.fort, s.preview.id = "", ""
	}
}

// openPreview asks Pylon for a preview for the caller. The answer carries a single-use
// ticket: never log it.
func (s *Server) openPreview(w http.ResponseWriter, r *http.Request, fort string) *domain.ProxyError {
	if !s.ownPage(r) || !isJSON(r.Header) {
		foreign(w)
		return nil
	}
	body, ok := httpx.ReadBody(w, r)
	if !ok {
		return nil
	}
	var in struct {
		Ref string `json:"preview_ref"`
	}
	if json.Unmarshal(body, &in) != nil || in.Ref == "" {
		http.Error(w, "preview_ref is required", http.StatusBadRequest)
		return nil
	}
	parent := "" // the apps read it through the relay
	if !s.App {
		// The page doesn't choose who may frame it. ownPage has checked its Origin.
		if parent = strings.TrimSuffix(s.PublicOrigin, "/"); parent == "" {
			parent = r.Header.Get("Origin")
		}
		if parent == "" {
			foreign(w)
			return nil
		}
	} else if s.Previews == nil {
		http.Error(w, "no previews here", http.StatusNotFound)
		return nil
	}
	ask, err := s.PreviewRequest(in.Ref, parent)
	if err != nil {
		http.Error(w, "invalid preview_ref", http.StatusBadRequest)
		return nil
	}
	w.Header().Set("Cache-Control", "private, no-store")
	resp, perr := s.ask(w, r, fort, "/v1/previews", "", http.Header{"Content-Type": {"application/json"}}, ask)
	if resp == nil {
		return perr
	}
	if !s.App || resp.StatusCode/100 != 2 {
		httpx.Answer(w, resp)
		return nil
	}
	defer resp.Body.Close()
	p := domain.Preview{}
	answer, err := io.ReadAll(io.LimitReader(resp.Body, maxPreviewAnswer))
	if err == nil {
		p, err = s.Preview(answer)
	}
	if err == nil {
		p, err = s.showPreview(r.Context(), fort, p)
	}
	if err != nil {
		perr := &domain.ProxyError{Status: http.StatusBadGateway, Text: "the preview could not be opened", Cause: err}
		httpx.Refuse(w, perr.Status, perr.Text)
		return perr
	}
	writeJSON(w, http.StatusCreated, p)
	return nil
}

// showPreview serves p to the app's page instead of the one before.
func (s *Server) showPreview(ctx context.Context, fort string, p domain.Preview) (domain.Preview, error) {
	f, err := s.Lookup(ctx, fort)
	if err != nil {
		return p, err
	}
	base, at := f.PylonURL(), "/v1/previews/"+url.PathEscape(p.ID)+"/proxy"
	s.preview.mu.Lock()
	defer s.preview.mu.Unlock()
	p.LaunchURL, err = s.Previews.Open(p.ID, p.Expires, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hasDotSegment(strings.TrimPrefix(r.URL.EscapedPath(), "/")) {
			http.Error(w, "invalid path", http.StatusBadRequest)
			return
		}
		s.Proxy.Relay(w, r, domain.ProxyTarget{Base: base, Path: at + r.URL.EscapedPath(), Query: r.URL.RawQuery, Bearer: s.Auth.Token(r.Context(), fort, nil)})
	}))
	if err != nil {
		return p, err
	}
	p.Origin = s.Previews.Origin()
	if old, oldFort := s.preview.id, s.preview.fort; old != "" {
		go s.deletePreview(oldFort, old)
	}
	s.preview.fort, s.preview.id = fort, p.ID
	return p, nil
}

// deletePreview ends a preview at Pylon that the page replaced without ending it.
func (s *Server) deletePreview(fort, id string) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	f, err := s.Lookup(ctx, fort)
	if err != nil {
		return
	}
	resp, perr := s.Proxy.Do(ctx, http.MethodDelete, domain.ProxyTarget{Base: f.PylonURL(), Path: "/v1/previews/" + url.PathEscape(id), Bearer: s.Auth.Token(ctx, fort, nil)}, http.Header{}, nil)
	if perr != nil {
		slog.Warn("a replaced preview goes on until it expires", "error", perr)
		return
	}
	resp.Body.Close()
}

// endPreview ends a preview here at once, whatever Pylon says, and then there.
func (s *Server) endPreview(w http.ResponseWriter, r *http.Request, fort, raw string) *domain.ProxyError {
	if !s.ownPage(r) {
		foreign(w)
		return nil
	}
	id, err := url.PathUnescape(raw)
	if err != nil || id == "" || id == "." || id == ".." || strings.ContainsAny(id, `/\`) {
		http.Error(w, "invalid preview id", http.StatusBadRequest)
		return nil
	}
	if s.Previews != nil {
		s.preview.mu.Lock()
		if s.preview.fort == fort && s.preview.id == id {
			s.Previews.End(id)
			s.preview.fort, s.preview.id = "", ""
		}
		s.preview.mu.Unlock()
	}
	return s.pylon(w, r, fort, "/v1/previews/"+url.PathEscape(id), "", nil, nil)
}

// framePolicy lets a page of the web server frame its own origin and the previews of its
// fort, as Pylon declares them, and nothing else. The apps' listener has a policy of its own.
func (s *Server) framePolicy(w http.ResponseWriter, r *http.Request) {
	if s.App {
		return
	}
	policy := "frame-src 'self'"
	if source := s.previewSource(r); source != "" {
		policy += " " + source
	}
	w.Header().Set("Content-Security-Policy", policy)
}

// previewSource: a page keeps the policy that it came with. So when the fort hasn't said
// yet, as before the first sign-in, a signed-in caller's page waits a moment for it.
func (s *Server) previewSource(r *http.Request) string {
	fort := s.main()
	f := s.state(fort)
	if source := f.PreviewSource(); source != "" {
		return source
	}
	header, done := r.Header.Clone(), make(chan struct{})
	// Not with r's context: a look that is cut short would forget the fort's services.
	ctx := context.WithoutCancel(r.Context())
	go func() {
		defer close(done)
		token := s.Auth.Token(ctx, fort, header)
		if token == "" {
			return
		}
		f.refreshing.Lock() // others wait for the same look
		defer f.refreshing.Unlock()
		f.mu.Lock()
		due := time.Since(f.refreshed) >= 10*time.Second
		f.mu.Unlock()
		if due && f.PreviewSource() == "" {
			s.refresh(ctx, fort, token)
			f.mu.Lock()
			f.refreshed = time.Now()
			f.mu.Unlock()
		}
	}()
	select {
	case <-done:
	case <-time.After(frameWait):
	}
	return f.PreviewSource()
}
