// SPDX-License-Identifier: Apache-2.0

// Package proxy passes HTTP requests and WebSockets on to a fort's services
// without changing or buffering what it doesn't have to. Which credentials go
// along is the caller's decision, made in a Target.
package proxy

import (
	"bytes"
	"cmp"
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
	"github.com/Work-Fort/Scope/go/scope/internal/httpx"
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

func targetURL(t domain.ProxyTarget) (*url.URL, error) {
	u, err := url.Parse(strings.TrimRight(t.Base, "/") + t.Path)
	if err != nil || u.Host == "" || u.Scheme != "http" && u.Scheme != "https" {
		return nil, errors.New("bad service address")
	}
	u.RawQuery, u.Fragment = t.Query, ""
	return u, nil
}

var (
	errNoResponse = &domain.ProxyError{Status: http.StatusGatewayTimeout, Text: "timed out waiting for the backend's response"}
	errStalled    = &domain.ProxyError{Status: http.StatusGatewayTimeout, Text: "upload stalled"}
	errIdle       = &domain.ProxyError{Status: http.StatusGatewayTimeout, Text: "backend response stalled"}
	errAbandoned  = errors.New("upload abandoned")
)

// Proxy holds the connections to the backends.
type Proxy struct {
	Log            *slog.Logger // nil: slog.Default()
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

func (p *Proxy) log() *slog.Logger { return cmp.Or(p.Log, slog.Default()) }

// CloseIdle closes the connections that no request uses.
func (p *Proxy) CloseIdle() { p.stream.CloseIdleConnections() }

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
func (p *Proxy) Do(ctx context.Context, method string, t domain.ProxyTarget, header http.Header, body []byte) (*http.Response, *domain.ProxyError) {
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

func (p *Proxy) send(ctx context.Context, tr *http.Transport, method string, t domain.ProxyTarget, header http.Header,
	prepare func(*http.Request, context.CancelCauseFunc) (answered func())) (*http.Response, *domain.ProxyError) {
	u, err := targetURL(t)
	if err != nil {
		return nil, &domain.ProxyError{Status: http.StatusBadGateway, Text: err.Error()}
	}
	ctx, cancel := context.WithCancelCause(ctx)
	req, err := http.NewRequestWithContext(ctx, method, u.String(), nil)
	if err != nil {
		cancel(nil)
		return nil, &domain.ProxyError{Status: http.StatusBadGateway, Text: "bad request for the service"}
	}
	req.URL = u // keeps the path's escaping
	req.Header = outgoing(header, t, u)
	answered := prepare(req, cancel)
	resp, err := tr.RoundTrip(req) // never follows a redirect
	answered()
	if err != nil {
		cause := context.Cause(ctx)
		cancel(nil)
		var ours *domain.ProxyError
		if errors.As(cause, &ours) {
			return nil, ours
		}
		return nil, &domain.ProxyError{Status: http.StatusBadGateway, Text: "service unreachable", Cause: err}
	}
	dropHop(resp.Header)
	if !t.SessionCookie {
		// A service never gets a cookie, so one it sets could only replace the
		// user's own.
		resp.Header.Del("Set-Cookie")
	}
	dropReserved(resp.Header)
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

// Forward passes r on to t. It returns an error when Scope had to answer itself
// because the backend couldn't; the answer is written either way.
func (p *Proxy) Forward(w http.ResponseWriter, r *http.Request, t domain.ProxyTarget) *domain.ProxyError {
	if IsStreamingUpload(r, t.Path) {
		return p.forwardUpload(w, r, t)
	}
	body, ok := httpx.ReadBody(w, r)
	if !ok {
		return nil
	}
	resp, perr := p.Do(r.Context(), r.Method, t, r.Header, body)
	if perr != nil {
		httpx.Refuse(w, perr.Status, perr.Text)
		return perr
	}
	httpx.Answer(w, resp)
	return nil
}

func (p *Proxy) forwardUpload(w http.ResponseWriter, r *http.Request, t domain.ProxyTarget) *domain.ProxyError {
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
		httpx.Refuse(w, perr.Status, perr.Text)
	} else {
		if resp.StatusCode >= 400 {
			close(up.held) // refused: send no more, but read the answer first
		}
		func() {
			defer up.abort()
			httpx.Answer(w, resp)
		}()
	}
	httpx.Drain(rc, readerFunc(up.discard))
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
