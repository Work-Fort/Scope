// SPDX-License-Identifier: Apache-2.0

package host

import (
	"context"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/server"
)

// NotificationAuth is what native code needs to read the notification streams
// itself. It holds tokens: never give it to the page, and never log it.
type NotificationAuth struct {
	Fort string `json:"fort"`
	// Server and Session are Sharkfin's.
	Server  string `json:"server_url"`
	Session string `json:"session_token"`
	// Token goes to Services.
	Token string `json:"oidc_token"`
	// Services is null while they aren't known: keep the earlier ones.
	Services []server.NotificationService `json:"services"`
}

func (NotificationAuth) String() string   { return "host.NotificationAuth{…}" }
func (NotificationAuth) GoString() string { return "host.NotificationAuth{…}" }

// NotificationAuth returns nil when the user is signed out. refused is a token
// that a service didn't take, or "": then it is replaced.
func (h *Host) NotificationAuth(ctx context.Context, refused string) (*NotificationAuth, error) {
	// An unreadable store is no sign-out.
	if s, err := h.db.OIDCSession(ctx, h.Fort); err != nil || s == nil {
		return nil, err
	}
	if _, err := h.account.Session(ctx, h.Fort, nil); err != nil {
		return nil, nil
	}
	if refused != "" {
		h.account.Refused(h.Fort, refused, nil)
	}
	token := h.account.Token(ctx, h.Fort, nil)
	services := h.server.NotificationServices(ctx)
	s, err := h.db.OIDCSession(ctx, h.Fort) // after all that took time
	if err != nil || s == nil || s.SessionToken == "" {
		return nil, err
	}
	return &NotificationAuth{Fort: h.Fort, Server: s.ServerURL, Session: s.SessionToken, Token: token, Services: services}, nil
}

// ApplyFrame stores a frame of a stream that native code reads, and shows it in
// the bell. Frames of one stream must come in their order.
func (h *Host) ApplyFrame(ctx context.Context, service string, frame []byte) {
	h.server.ApplyFrame(ctx, service, frame)
}

// MarkSourceRead: the user handled the notification of service's message id.
func (h *Host) MarkSourceRead(ctx context.Context, service string, id int64) error {
	return h.server.MarkSourceRead(ctx, service, id)
}

// DownloadLink: see server.Server.
func (h *Host) DownloadLink(ctx context.Context, path string) (string, error) {
	return h.server.DownloadLink(ctx, path)
}

// Call asks a service of the main fort as the user: see server.Server.
func (h *Host) Call(ctx context.Context, service, method, path string, body []byte) (status int, answer []byte, err error) {
	return h.server.Call(ctx, service, method, path, body)
}

// CallFort is Call for any of the user's forts.
func (h *Host) CallFort(ctx context.Context, fort, service, method, path string, body []byte) (status int, answer []byte, err error) {
	return h.server.CallFort(ctx, fort, service, method, path, body)
}

// Dial opens a WebSocket to a service of the main fort as the user.
func (h *Host) Dial(ctx context.Context, service, path string) (*websocket.Conn, error) {
	return h.server.Dial(ctx, service, path)
}
