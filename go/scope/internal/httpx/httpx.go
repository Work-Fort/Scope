// SPDX-License-Identifier: Apache-2.0

// Package httpx answers callers: the pieces of HTTP that the server and the proxy
// share. It sends nothing anywhere else; that is for the adapters, with netx.
package httpx

import (
	"io"
	"net/http"
	"strconv"
	"time"

	"github.com/gorilla/websocket"
)

const (
	// MaxBuffered is the largest request body that is buffered.
	MaxBuffered = 10 << 20
	// MaxMessage is the largest WebSocket message.
	MaxMessage = 64 << 20

	// drainIdle: stop discarding a refused body when the caller pauses this long.
	drainIdle = 30 * time.Second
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
		c.SetReadLimit(MaxMessage)
	}
	return c, err
}

// Answer writes resp as it arrives and closes it. When the backend breaks off,
// so does the answer: the caller must not take it for complete.
func Answer(w http.ResponseWriter, resp *http.Response) {
	defer resp.Body.Close()
	h := w.Header()
	for name, v := range resp.Header {
		h[name] = v
	}
	if resp.Header.Get("Content-Type") == "" {
		h["Content-Type"] = nil // no guessing
	}
	w.WriteHeader(resp.StatusCode)
	rc := http.NewResponseController(w)
	rc.Flush() // the head of an event stream, before its first event
	buf := make([]byte, 32<<10)
	for {
		n, err := resp.Body.Read(buf)
		if n > 0 {
			if _, werr := w.Write(buf[:n]); werr != nil {
				return // the caller left
			}
			rc.Flush()
		}
		if err == io.EOF {
			return
		}
		if err != nil {
			panic(http.ErrAbortHandler)
		}
	}
}

// Refuse answers in plain text, complete at once even when the caller is still
// sending its body.
func Refuse(w http.ResponseWriter, status int, text string) {
	h := w.Header()
	h.Set("Content-Type", "text/plain; charset=utf-8")
	h.Set("Content-Length", strconv.Itoa(len(text)))
	w.WriteHeader(status)
	io.WriteString(w, text)
	http.NewResponseController(w).Flush()
}

// ReadBody buffers a body of at most MaxBuffered. Otherwise it answers itself
// and returns false.
func ReadBody(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	body, err := io.ReadAll(io.LimitReader(r.Body, MaxBuffered+1))
	if err != nil {
		Refuse(w, http.StatusBadRequest, "body read failed")
		return nil, false
	}
	if len(body) > MaxBuffered {
		rc := http.NewResponseController(w)
		rc.EnableFullDuplex()
		Refuse(w, http.StatusRequestEntityTooLarge, "request body too large")
		Drain(rc, r.Body)
		return nil, false
	}
	return body, true
}

// Drain reads and drops the rest of a body. Browsers send all of it before they
// look at the answer; closing on them would show as a network error.
func Drain(rc *http.ResponseController, body io.Reader) {
	buf := make([]byte, 32<<10)
	for {
		rc.SetReadDeadline(time.Now().Add(drainIdle))
		if _, err := body.Read(buf); err != nil {
			if err == io.EOF {
				rc.SetReadDeadline(time.Time{})
			}
			return
		}
	}
}
