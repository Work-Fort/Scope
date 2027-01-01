// SPDX-License-Identifier: Apache-2.0

package proxy

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/httpx"
	"github.com/Work-Fort/Scope/go/scope/internal/netx"
)

const (
	writeWait   = 90 * time.Second
	closeWait   = 2 * time.Second
	controlWait = 5 * time.Second
)

// WebSocket connects the caller to t and pipes both ways until one side ends. A
// backend that refuses shows as close code 4000 + its status, which a browser
// can read; the HTTP status of a failed handshake it can't. Both sides are closed when
// r's context ends, which net/http doesn't do for a hijacked connection by itself.
func (p *Proxy) WebSocket(w http.ResponseWriter, r *http.Request, t domain.ProxyTarget, service string) {
	client, err := httpx.Upgrade(w, r)
	if err != nil {
		return // answered by the upgrader
	}
	defer client.Close()
	h, u, err := wsTarget(t)
	if err != nil {
		closeWith(client, 4502, "upstream websocket unavailable")
		return
	}
	backend, resp, err := netx.Dialer().DialContext(r.Context(), u, h)
	if err != nil {
		code, reason := closeFor(resp, err)
		p.log().Error("WS proxy: backend refused", "service", service, "code", code)
		closeWith(client, code, reason)
		return
	}
	defer backend.Close()
	backend.SetReadLimit(httpx.MaxMessage)

	defer context.AfterFunc(r.Context(), func() {
		for _, c := range []*websocket.Conn{client, backend} {
			c.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseGoingAway, ""), time.Now().Add(time.Second))
			c.Close()
		}
	})()

	done := make(chan struct{}, 2)
	go pipe(client, backend, done)
	go pipe(backend, client, done)
	<-done
	<-done
}

// Dial connects native code itself to t. Its errors name no address.
func (p *Proxy) Dial(ctx context.Context, t domain.ProxyTarget) (*websocket.Conn, error) {
	h, u, err := wsTarget(t)
	if err != nil {
		return nil, errors.New("upstream websocket unavailable")
	}
	c, resp, err := netx.Dialer().DialContext(ctx, u, h)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		code, reason := closeFor(resp, err)
		return nil, &websocket.CloseError{Code: code, Text: reason}
	}
	c.SetReadLimit(httpx.MaxMessage)
	return c, nil
}

func wsTarget(t domain.ProxyTarget) (http.Header, string, error) {
	h := http.Header{}
	if t.Bearer != "" {
		h.Set("Authorization", "Bearer "+t.Bearer)
	}
	u, err := targetURL(t)
	if err != nil {
		return nil, "", err
	}
	u.Scheme = map[string]string{"http": "ws", "https": "wss"}[u.Scheme]
	return h, u.String(), nil
}

// pipe copies messages, pings, pongs and the close from src to dst.
func pipe(dst, src *websocket.Conn, done chan<- struct{}) {
	defer func() { done <- struct{}{} }()
	forward := func(kind int) func(string) error {
		return func(data string) error {
			dst.WriteControl(kind, []byte(data), time.Now().Add(controlWait))
			return nil
		}
	}
	src.SetPingHandler(forward(websocket.PingMessage))
	src.SetPongHandler(forward(websocket.PongMessage))
	for {
		kind, data, err := src.ReadMessage()
		if err == nil {
			dst.SetWriteDeadline(time.Now().Add(writeWait))
			err = dst.WriteMessage(kind, data)
		}
		if err != nil {
			code, reason := websocket.CloseGoingAway, ""
			var ce *websocket.CloseError
			if errors.As(err, &ce) && ce.Code != websocket.CloseAbnormalClosure && ce.Code != websocket.CloseTLSHandshake {
				code, reason = ce.Code, ce.Text // 1005 (no code) becomes an empty close
			}
			closeWith(dst, code, reason)
			// Give the other direction a moment to receive the close's answer.
			dst.SetReadDeadline(time.Now().Add(closeWait))
			src.SetReadDeadline(time.Now().Add(closeWait))
			return
		}
	}
}

func closeWith(c *websocket.Conn, code int, reason string) {
	c.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(controlWait))
}

func closeFor(resp *http.Response, err error) (int, string) {
	if resp == nil || !errors.Is(err, websocket.ErrBadHandshake) {
		return 4502, "upstream websocket unavailable"
	}
	code := 4502
	if resp.StatusCode >= 400 && resp.StatusCode < 500 {
		code = 4000 + resp.StatusCode
	}
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
	reason := strings.TrimSpace(string(body))
	if reason == "" || !utf8.ValidString(reason) {
		if reason = http.StatusText(resp.StatusCode); reason == "" {
			reason = "upstream error"
		}
	}
	for len(reason) > 100 {
		_, n := utf8.DecodeLastRuneInString(reason)
		reason = reason[:len(reason)-n]
	}
	return code, reason
}
