// SPDX-License-Identifier: Apache-2.0

// Package proxy passes HTTP requests and WebSockets on to a fort's services
// without changing or buffering what it doesn't have to. Which credentials go
// along is the caller's decision, made in a Target.
package proxy

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/netx"
)

// Limits of proxied requests. There is no total limit, so long playback and slow
// uploads are not cut off.
type Limits struct {
	Connect time.Duration
	// Idle is the longest pause in which nothing moves.
	Idle time.Duration
	// Response is the longest wait for the answer to a request without a
	// streamed body; UploadResponse the same once a streamed one is sent.
	// Sharkfin answers only after copying the whole file to its storage.
	Response, UploadResponse time.Duration
}

var DefaultLimits = Limits{Connect: 10 * time.Second, Idle: 90 * time.Second, Response: 2 * time.Minute, UploadResponse: 15 * time.Minute}

// drainIdle: stop discarding a refused body when the caller pauses this long.
const drainIdle = 30 * time.Second

// Target is where a request goes and which credentials go with it.
type Target struct {
	Base string
	// Path is escaped, as it came; Query is passed on verbatim.
	Path, Query string
	// Bearer is the only Authorization the backend gets.
	Bearer string
	// SessionCookie passes the caller's session cookie on. Whoever has it can get
	// a token for the user: only for the sign-in service. Only its answers may set
	// cookies.
	SessionCookie bool
}

func (t Target) url() (*url.URL, error) {
	u, err := url.Parse(strings.TrimRight(t.Base, "/") + t.Path)
	if err != nil || u.Host == "" || u.Scheme != "http" && u.Scheme != "https" {
		return nil, errors.New("bad service address")
	}
	u.RawQuery, u.Fragment = t.Query, ""
	return u, nil
}

// Error is a request that got no answer from the backend. Its text is for the
// caller: no addresses, and no query, which can hold a signature.
type Error struct {
	Status int
	Text   string
	Cause  error
}

func (e *Error) Error() string { return e.Text }
func (e *Error) Unwrap() error { return e.Cause }

var (
	errNoResponse = &Error{Status: http.StatusGatewayTimeout, Text: "timed out waiting for the backend's response"}
	errStalled    = &Error{Status: http.StatusGatewayTimeout, Text: "upload stalled"}
	errIdle       = &Error{Status: http.StatusGatewayTimeout, Text: "backend response stalled"}
	errAbandoned  = errors.New("upload abandoned")
)

// Proxy holds the connections to the backends.
type Proxy struct {
	limits         Limits
	stream, upload *http.Transport
}

func New(l Limits) *Proxy {
	dial := (&net.Dialer{Timeout: l.Connect, KeepAlive: 30 * time.Second}).DialContext
	return &Proxy{
		limits: l,
		stream: &http.Transport{
			Proxy: http.ProxyFromEnvironment, DialContext: dial, TLSClientConfig: netx.TLSConfig(), TLSHandshakeTimeout: l.Connect,
			DisableCompression: true, ForceAttemptHTTP2: true, IdleConnTimeout: 90 * time.Second, MaxIdleConnsPerHost: 32,
		},
		// A server that refuses a large upload answers and closes while the body is
		// still being sent. net/http then may report the failed write and drop the
		// answer. Ignoring write errors leaves the read side to tell what happened.
		// HTTP/1 only, and no reuse: an upload can't be sent again when a pooled
		// connection turns out to be dead.
		upload: &http.Transport{
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				c, err := dial(ctx, network, addr)
				if err != nil {
					return nil, err
				}
				return &uploadConn{Conn: c}, nil
			},
			TLSClientConfig: netx.TLSConfig(), TLSHandshakeTimeout: l.Connect,
			DisableCompression: true, DisableKeepAlives: true, ReadBufferSize: 32 << 10, WriteBufferSize: 64 << 10,
		},
	}
}

type uploadConn struct {
	net.Conn
	failed bool // only the writer uses it
}

func (c *uploadConn) Write(p []byte) (int, error) {
	if !c.failed {
		n, err := c.Conn.Write(p)
		if err == nil {
			return n, nil
		}
		c.failed = true
	}
	return len(p), nil
}

// Do sends a request with a buffered body and returns the answer's head. The
// body stops with an error when it stalls. Close it.
func (p *Proxy) Do(ctx context.Context, method string, t Target, header http.Header, body []byte) (*http.Response, *Error) {
	return p.send(ctx, p.stream, method, t, header, func(req *http.Request, cancel context.CancelCauseFunc) func() {
		if len(body) > 0 {
			req.Body = io.NopCloser(bytes.NewReader(body))
			req.GetBody = func() (io.ReadCloser, error) { return io.NopCloser(bytes.NewReader(body)), nil }
			req.ContentLength = int64(len(body))
		}
		timer := time.AfterFunc(p.limits.Response, func() { cancel(errNoResponse) })
		return func() { timer.Stop() }
	})
}

func (p *Proxy) send(ctx context.Context, tr *http.Transport, method string, t Target, header http.Header,
	prepare func(*http.Request, context.CancelCauseFunc) (answered func())) (*http.Response, *Error) {
	u, err := t.url()
	if err != nil {
		return nil, &Error{http.StatusBadGateway, err.Error(), nil}
	}
	ctx, cancel := context.WithCancelCause(ctx)
	req, err := http.NewRequestWithContext(ctx, method, u.String(), nil)
	if err != nil {
		cancel(nil)
		return nil, &Error{http.StatusBadGateway, "bad request for the service", nil}
	}
	req.URL = u // keeps the path's escaping
	req.Header = outgoing(header, t, u)
	answered := prepare(req, cancel)
	resp, err := tr.RoundTrip(req) // never follows a redirect
	answered()
	if err != nil {
		cause := context.Cause(ctx)
		cancel(nil)
		var ours *Error
		if errors.As(cause, &ours) {
			return nil, ours
		}
		return nil, &Error{http.StatusBadGateway, "service unreachable", err}
	}
	dropHop(resp.Header)
	if !t.SessionCookie {
		// A service never gets a cookie, so one it sets could only replace the
		// user's own.
		resp.Header.Del("Set-Cookie")
	}
	resp.Body = &idleBody{body: resp.Body, idle: p.limits.Idle, cancel: cancel}
	return resp, nil
}

// idleBody ends the request when one read takes too long. Time the caller takes
// between reads doesn't count.
type idleBody struct {
	body   io.ReadCloser
	idle   time.Duration
	cancel context.CancelCauseFunc
	timer  *time.Timer
}

func (b *idleBody) Read(p []byte) (int, error) {
	if b.timer == nil {
		b.timer = time.AfterFunc(b.idle, func() { b.cancel(errIdle) })
	} else {
		b.timer.Reset(b.idle)
	}
	defer b.timer.Stop()
	return b.body.Read(p)
}

func (b *idleBody) Close() error {
	err := b.body.Close()
	b.cancel(nil)
	return err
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

// Forward passes r on to t. It returns an *Error when Scope had to answer itself
// because the backend couldn't; the answer is written either way.
func (p *Proxy) Forward(w http.ResponseWriter, r *http.Request, t Target) *Error {
	if IsStreamingUpload(r, t.Path) {
		return p.forwardUpload(w, r, t)
	}
	body, ok := ReadBody(w, r)
	if !ok {
		return nil
	}
	resp, perr := p.Do(r.Context(), r.Method, t, r.Header, body)
	if perr != nil {
		Refuse(w, perr.Status, perr.Text)
		return perr
	}
	Answer(w, resp)
	return nil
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
		drain(rc, r.Body)
		return nil, false
	}
	return body, true
}

// drain reads and drops the rest of a body. Browsers send all of it before they
// look at the answer; closing on them would show as a network error.
func drain(rc *http.ResponseController, body io.Reader) {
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

func (p *Proxy) forwardUpload(w http.ResponseWriter, r *http.Request, t Target) *Error {
	rc := http.NewResponseController(w)
	rc.EnableFullDuplex() // answers may come while the body is still arriving
	up := &uploadBody{src: r.Body, last: time.Now(), held: make(chan struct{}), aborted: make(chan struct{})}
	resp, perr := p.send(r.Context(), p.upload, r.Method, t, r.Header, func(req *http.Request, cancel context.CancelCauseFunc) func() {
		if r.ContentLength != 0 {
			// Its declared length lets the backend refuse a large one at once.
			req.Body, req.ContentLength = up, r.ContentLength
		} else {
			up.finish()
		}
		return up.watch(p.limits, cancel)
	})
	if perr != nil {
		up.abort()
		Refuse(w, perr.Status, perr.Text)
	} else {
		if resp.StatusCode >= 400 {
			close(up.held) // refused: send no more, but read the answer first
		}
		func() {
			defer up.abort()
			Answer(w, resp)
		}()
	}
	rc.SetReadDeadline(time.Now().Add(drainIdle))
	drain(rc, readerFunc(up.discard))
	return perr
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

// uploadBody is a body on its way from the caller to the backend, sent once.
type uploadBody struct {
	src     io.Reader
	reading sync.Mutex // one reader of src: the transport, then drain

	held, aborted chan struct{}
	once          sync.Once

	mu       sync.Mutex
	last     time.Time
	finished bool
}

func (u *uploadBody) discard(p []byte) (int, error) {
	u.reading.Lock()
	defer u.reading.Unlock()
	return u.src.Read(p)
}

// wait blocks while the upload is held; it returns whether it is over.
func (u *uploadBody) wait() bool {
	select {
	case <-u.held:
		<-u.aborted
		return true
	case <-u.aborted:
		return true
	default:
		return false
	}
}

func (u *uploadBody) Read(p []byte) (int, error) {
	if u.wait() {
		return 0, errAbandoned
	}
	n, err := u.discard(p)
	if u.wait() {
		return 0, errAbandoned
	}
	u.mu.Lock()
	u.last = time.Now()
	u.mu.Unlock()
	if err == io.EOF {
		u.finish()
	}
	return n, err
}

// Close is called by the transport when it is done with the body.
func (u *uploadBody) Close() error { u.finish(); return nil }

func (u *uploadBody) abort() { u.once.Do(func() { close(u.aborted) }) }

func (u *uploadBody) finish() {
	u.mu.Lock()
	defer u.mu.Unlock()
	if !u.finished {
		u.finished, u.last = true, time.Now()
	}
}

// watch cancels the request when nothing moves for too long, until it is
// answered. Every chunk sent on moves the deadline.
func (u *uploadBody) watch(l Limits, cancel context.CancelCauseFunc) (answered func()) {
	done := make(chan struct{})
	go func() {
		for {
			u.mu.Lock()
			deadline, why := u.last.Add(l.Idle), errStalled
			if u.finished {
				deadline, why = u.last.Add(l.UploadResponse), errNoResponse
			}
			u.mu.Unlock()
			left := time.Until(deadline)
			if left <= 0 {
				cancel(why)
				return
			}
			// Look again soon enough to notice that the body is finished.
			t := time.NewTimer(min(left, l.Idle))
			select {
			case <-done:
				t.Stop()
				return
			case <-t.C:
			}
		}
	}()
	return func() { close(done) }
}
