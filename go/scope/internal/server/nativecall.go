// SPDX-License-Identifier: Apache-2.0

package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"slices"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// maxAnswer is the most that Call reads of a service's answer.
const maxAnswer = 16 << 20

var errNoService = errors.New("the fort doesn't have this service, or you aren't signed in")

// nativeTarget is path of a fort's service with the user's token. Only the
// services that Pylon lists get one, as for the page's requests.
func (s *Server) nativeTarget(ctx context.Context, fort, method, service, path string) (t domain.ProxyTarget, err error) {
	r, err := http.NewRequestWithContext(ctx, method, path, nil)
	if err != nil || r.URL.Host != "" || r.URL.Scheme != "" || len(path) == 0 || path[0] != '/' || hasDotSegment(r.URL.EscapedPath()) {
		return t, errors.New("invalid path")
	}
	for _, svc := range s.services(ctx, fort) {
		if svc.Name == service && !svc.Hosted() {
			t = domain.ProxyTarget{Base: svc.BaseURL, Path: r.URL.EscapedPath(), Query: r.URL.RawQuery,
				Bearer: s.Auth.ServiceToken(ctx, fort, svc, nil)}
			if t.Bearer == "" {
				return t, errNoService
			}
			return t, nil
		}
	}
	return t, errNoService
}

// Call asks a service of the main fort as the user, for native code. body is JSON.
func (s *Server) Call(ctx context.Context, service, method, path string, body []byte) (status int, answer []byte, err error) {
	return s.CallFort(ctx, s.main(), service, method, path, body)
}

// CallFort is Call for any of the user's forts.
func (s *Server) CallFort(ctx context.Context, fort, service, method, path string, body []byte) (status int, answer []byte, err error) {
	status, answer, token, err := s.call(ctx, fort, service, method, path, body)
	if err == nil && status == http.StatusUnauthorized {
		// Once more, if there is a newer token.
		s.Auth.Refused(fort, token, nil)
		if t, terr := s.nativeTarget(ctx, fort, method, service, path); terr == nil && t.Bearer != token {
			status, answer, _, err = s.call(ctx, fort, service, method, path, body)
		}
	}
	return status, answer, err
}

func (s *Server) call(ctx context.Context, fort, service, method, path string, body []byte) (status int, answer []byte, token string, err error) {
	t, err := s.nativeTarget(ctx, fort, method, service, path)
	if err != nil {
		return 0, nil, "", err
	}
	h := http.Header{"Accept": {"application/json"}}
	if len(body) > 0 {
		h.Set("Content-Type", "application/json")
	}
	resp, perr := s.Proxy.Do(ctx, method, t, h, body)
	if perr != nil {
		return 0, nil, t.Bearer, perr
	}
	defer resp.Body.Close()
	answer, err = io.ReadAll(io.LimitReader(resp.Body, maxAnswer+1))
	if err == nil && len(answer) > maxAnswer {
		err = errors.New("the service's answer is too large")
	}
	return resp.StatusCode, answer, t.Bearer, err
}

// Dial opens a WebSocket to a service of the main fort as the user, for native code.
func (s *Server) Dial(ctx context.Context, service, path string) (*websocket.Conn, error) {
	return s.DialFort(ctx, s.main(), service, path)
}

// DialFort is Dial for any of the user's forts.
func (s *Server) DialFort(ctx context.Context, fort, service, path string) (*websocket.Conn, error) {
	t, err := s.nativeTarget(ctx, fort, http.MethodGet, service, path)
	if err != nil {
		return nil, err
	}
	c, err := s.Proxy.Dial(ctx, t)
	var refused *websocket.CloseError
	if errors.As(err, &refused) && refused.Code == 4000+http.StatusUnauthorized {
		// Once more, if there is a newer token.
		s.Auth.Refused(fort, t.Bearer, nil)
		if newer, terr := s.nativeTarget(ctx, fort, http.MethodGet, service, path); terr == nil && newer.Bearer != t.Bearer {
			return s.Proxy.Dial(ctx, newer)
		}
	}
	return c, err
}

// HasService tells native code whether a fort has a service.
func (s *Server) HasService(ctx context.Context, fort, name string) bool {
	return slices.ContainsFunc(s.services(ctx, fort), func(svc domain.TrackedService) bool { return svc.Name == name && !svc.Hosted() })
}
