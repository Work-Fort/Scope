// SPDX-License-Identifier: Apache-2.0

package proxy

import (
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/netx"
)

const (
	maxMessage  = 64 << 20
	writeWait   = 90 * time.Second
	closeWait   = 2 * time.Second
	controlWait = 5 * time.Second
)

// Upgrade accepts the caller's WebSocket. Any origin may connect here, as in
// scope-server; the private host checks it before. A subprotocol that is already
// among the answer's headers is confirmed.
func Upgrade(w http.ResponseWriter, r *http.Request) (*websocket.Conn, error) {
	h := http.Header{}
	if p := w.Header().Get("Sec-WebSocket-Protocol"); p != "" {
		h.Set("Sec-WebSocket-Protocol", p)
	}
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	c, err := up.Upgrade(w, r, h)
	if err == nil {
		c.SetReadLimit(maxMessage)
	}
	return c, err
}

// WebSocket connects the caller to t and pipes both ways until one side ends. A
// backend that refuses shows as close code 4000 + its status, which a browser
// can read; the HTTP status of a failed handshake it can't.
func (p *Proxy) WebSocket(w http.ResponseWriter, r *http.Request, t Target, service string) {
	client, err := Upgrade(w, r)
	if err != nil {
		return // answered by the upgrader
	}
	defer client.Close()
	h := http.Header{}
	if t.Bearer != "" {
		h.Set("Authorization", "Bearer "+t.Bearer)
	}
	u, err := t.url()
	if err != nil {
		closeWith(client, 4502, "upstream websocket unavailable")
		return
	}
	u.Scheme = map[string]string{"http": "ws", "https": "wss"}[u.Scheme]
	backend, resp, err := netx.Dialer().DialContext(r.Context(), u.String(), h)
	if err != nil {
		code, reason := closeFor(resp, err)
		slog.Error("WS proxy: backend refused", "service", service, "code", code)
		closeWith(client, code, reason)
		return
	}
	defer backend.Close()
	backend.SetReadLimit(maxMessage)

	done := make(chan struct{}, 2)
	go pipe(client, backend, done)
	go pipe(backend, client, done)
	<-done
	<-done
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
