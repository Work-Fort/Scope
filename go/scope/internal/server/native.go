// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// What native code of an app asks of the server directly. None of it is
// reachable for the page.

// NotificationService is a service with a notification stream, as Android's
// notification service keeps them.
type NotificationService struct {
	Name string `json:"name"`
	Base string `json:"base_url"`
	Path string `json:"notification_path"`
}

// NotificationServices are the fort's services whose streams take the user's
// OIDC token. Sharkfin isn't one: it has a session of its own. nil: the services
// aren't known, for example without a network.
func (s *Server) NotificationServices(ctx context.Context, fort string) []NotificationService {
	all := s.services(ctx, fort)
	if len(all) == 0 {
		return nil
	}
	out := []NotificationService{}
	for _, svc := range all {
		if svc.Name != domain.SharkfinService && svc.MayGetUserToken() && subscribeURL(svc) != "" {
			out = append(out, NotificationService{svc.Name, strings.TrimRight(strings.TrimSpace(svc.BaseURL), "/"), strings.TrimSpace(*svc.NotificationPath)})
		}
	}
	return out
}

// ServiceNames are all services that take the user's OIDC token, also those that don't
// answer now and so are missing in NotificationServices. nil: they aren't known.
func (s *Server) ServiceNames(ctx context.Context, fort string) []string {
	var out []string
	for _, svc := range s.services(ctx, fort) {
		if svc.MayGetUserToken() {
			out = append(out, svc.Name)
		}
	}
	return out
}

// localOwner is the user of an app at fort; "" is the main one.
func (s *Server) localOwner(fort string) domain.Owner {
	if fort == "" {
		fort = s.main()
	}
	return domain.Owner{Fort: fort}
}

// ApplyFrame stores a frame of the stream of fort's service and tells the open shell.
func (s *Server) ApplyFrame(ctx context.Context, fort, service string, frame []byte) {
	owner := s.localOwner(fort)
	if e := s.Notifications(s.store.ForOwner(owner)).ApplyFrame(ctx, service, frame); e != nil {
		s.users.event(owner, *e)
	}
}

// MarkSourceRead marks the notification of service's message id read, and tells
// the open shell.
func (s *Server) MarkSourceRead(ctx context.Context, fort, service string, id int64) error {
	owner := s.localOwner(fort)
	ids, err := s.store.ForOwner(owner).MarkSourceRead(ctx, service, id)
	if err == nil && len(ids) > 0 {
		s.users.event(owner, domain.NotificationEvent{Read: &domain.NotificationsRead{ReadIDs: ids}})
	}
	return err
}

var errNoDirectLink = errors.New("this file has no direct download link")

// DownloadLink finds the address outside of Scope that a file below
// /forts/{fort}/api/{service} is downloaded from: files never pass through here.
// The address carries its own signature, and no token of the user. It is on https, or on
// plain http if the fort itself is.
func (s *Server) DownloadLink(ctx context.Context, path string) (string, error) {
	r, err := http.NewRequestWithContext(ctx, http.MethodGet, path, nil)
	if err != nil {
		return "", errNoDirectLink
	}
	rest, ok := strings.CutPrefix(r.URL.EscapedPath(), "/forts/")
	raw, rest, _ := strings.Cut(rest, "/")
	fort, err := url.PathUnescape(raw)
	rest, api := strings.CutPrefix(rest, "api/")
	if !ok || !api || err != nil || r.URL.Host != "" || hasDotSegment(rest) {
		return "", errNoDirectLink
	}
	t, _, ok := s.target(r, fort, rest)
	if !ok || t.SessionCookie {
		return "", errNoDirectLink
	}
	if domain.IsSignedMedia(t.Path, t.Query) {
		return s.direct(ctx, fort, strings.TrimRight(t.Base, "/")+t.Path+"?"+t.Query)
	}
	// Only the redirect is wanted, so the body is closed unread.
	resp, perr := s.Proxy.Do(ctx, http.MethodGet, t, http.Header{"Range": {"bytes=0-0"}}, nil)
	if perr != nil {
		return "", perr
	}
	resp.Body.Close()
	to := resp.Header.Get("Location")
	if resp.StatusCode/100 != 3 || to == "" {
		return "", errNoDirectLink
	}
	base, err := url.Parse(strings.TrimRight(t.Base, "/") + t.Path)
	if err != nil {
		return "", errNoDirectLink
	}
	u, err := base.Parse(to)
	if err != nil {
		return "", errNoDirectLink
	}
	return s.direct(ctx, fort, u.String())
}

// direct checks an address that a file of fort is downloaded from.
func (s *Server) direct(ctx context.Context, fort, raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil {
		return "", errNoDirectLink
	}
	if u.Scheme == "https" || u.Scheme == "http" && s.plainHTTP(ctx, fort) {
		return raw, nil
	}
	return "", errNoDirectLink
}

func (s *Server) plainHTTP(ctx context.Context, fort string) bool {
	f, err := s.Lookup(ctx, fort)
	return err == nil && f.PlainHTTP()
}

// PlainHTTPFile says whether the file at path, below /forts/{fort}/, belongs to a fort
// that is on plain http itself. Only such a file may come over plain http, also after a
// redirect of the storage.
func (s *Server) PlainHTTPFile(ctx context.Context, path string) bool {
	u, err := url.Parse(path)
	if err != nil || u.Host != "" {
		return false
	}
	rest, ok := strings.CutPrefix(u.EscapedPath(), "/forts/")
	raw, _, _ := strings.Cut(rest, "/")
	fort, err := url.PathUnescape(raw)
	return ok && err == nil && s.plainHTTP(ctx, fort)
}
