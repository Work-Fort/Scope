// SPDX-License-Identifier: Apache-2.0

package downloads

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

// idleAfter: a connection without a byte for this long is dead, for example after
// the machine slept, and the download is resumed on a new one.
const idleAfter = time.Minute

// Retry says how often a dropped connection or a 5xx answer is tried again.
type Retry struct {
	// Attempts in a row without a byte of progress before giving up.
	Attempts int
	// BaseDelay is the wait before the first one; it doubles up to MaxDelay.
	BaseDelay, MaxDelay time.Duration
}

// DefaultRetry is what the app uses.
var DefaultRetry = Retry{Attempts: 5, BaseDelay: 500 * time.Millisecond, MaxDelay: 8 * time.Second}

// delay before retry number n, from 1.
func (r Retry) delay(n int) time.Duration {
	d := r.BaseDelay
	for ; n > 1 && d < r.MaxDelay; n-- {
		d *= 2
	}
	return min(d, r.MaxDelay)
}

type failure int

const (
	cancelled failure = iota // by the user
	refused                  // by the server: expired link, missing file, ...
	failed                   // network trouble that outlasted the retries
	noLink                   // the service names no address to download from
	storage                  // the file can't be written: disk full, no permission, ...
)

// saveError is why a download did not finish. Its text never has the address.
type saveError struct {
	kind   failure
	status int
	text   string
}

func (e *saveError) Error() string {
	switch e.kind {
	case cancelled:
		return "cancelled"
	case refused:
		return fmt.Sprintf("the server answered %d", e.status)
	}
	return e.text
}

// reason is for the user.
func (e *saveError) reason() string {
	switch e.kind {
	case cancelled:
		return "Cancelled"
	case refused:
		switch e.status {
		case 401, 403, 410:
			return "Link expired"
		case 404:
			return "File not found"
		}
		return fmt.Sprintf("Server error %d", e.status)
	case failed:
		return "Network error"
	case noLink:
		return "File not available"
	}
	return "Could not save the file"
}

// retryable: trying the same link again might work. An expired or missing file
// stays so.
func (e *saveError) retryable() bool {
	switch e.kind {
	case cancelled:
		return false
	case refused:
		switch e.status {
		case 401, 403, 404, 410, 416:
			return false
		}
	}
	return true
}

// storageError leaves out the file's name.
func storageError(err error) *saveError {
	var pe *fs.PathError
	var le *os.LinkError
	if errors.As(err, &pe) {
		err = pe.Err
	} else if errors.As(err, &le) {
		err = le.Err
	}
	return &saveError{kind: storage, text: err.Error()}
}

// transient is trouble worth another try.
type transient string

func (t transient) Error() string { return string(t) }

var errInsecure = errors.New("redirect to an address that isn't allowed")

// describe says what went wrong on the network without the error's own text, which
// may have the signed address or a server's name.
func describe(err error) string {
	var ne net.Error
	var cert *tls.CertificateVerificationError
	switch {
	case errors.As(err, &cert):
		return "certificate not trusted"
	case errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, io.EOF):
		return "connection closed"
	case errors.Is(err, context.Canceled), errors.As(err, &ne) && ne.Timeout():
		return "no answer in time"
	}
	return "connection failed"
}

// allowed: whether a file may come from u. plainHTTP: also over plain http.
func allowed(u *url.URL, plainHTTP bool) bool {
	return (u.Scheme == "https" || plainHTTP && u.Scheme == "http") && u.Host != "" && u.User == nil
}

// newClient keeps no cookies and adds no credentials. Every redirect must be allowed, too.
func newClient(rt http.RoundTripper, plainHTTP bool) *http.Client {
	return &http.Client{Transport: rt, CheckRedirect: func(r *http.Request, via []*http.Request) error {
		// Go names the page before, which is a signed address here.
		r.Header.Del("Referer")
		if !allowed(r.URL, plainHTTP) {
			return errInsecure
		}
		if len(via) >= 10 {
			return errors.New("too many redirects")
		}
		return nil
	}}
}

// transfer saves one file into dir.
type transfer struct {
	transport http.RoundTripper // nil: http.DefaultTransport
	link      func(ctx context.Context, path string) (string, error)
	plainHTTP func(ctx context.Context, path string) bool // nil: never
	path      string                                      // of the attachment, for link and plainHTTP
	filename  string                                      // when the server names none
	dir       string
	retry     Retry

	named    func(name string)
	progress func(progress)

	// What the first answer told, kept to resume the file.
	file      *os.File
	name      string
	total     *uint64
	validator string // strong ETag or Last-Modified, sent as If-Range
	resumable bool   // the server takes "Range: bytes=..."

	offset   uint64
	speed    speedMeter
	throttle throttle
}

// run returns the path of the saved file. The final name appears only once the file
// is complete; the part file is removed on failure and cancellation.
func (t *transfer) run(ctx context.Context) (string, *saveError) {
	serr := t.fetch(ctx)
	if t.file == nil {
		if serr == nil {
			serr = &saveError{kind: failed, text: "no response"}
		}
		return "", serr
	}
	part := t.file.Name()
	if err := t.file.Close(); err != nil && serr == nil {
		serr = storageError(err)
	}
	if serr == nil {
		path, err := publish(part, t.dir, t.name)
		if err == nil {
			return path, nil
		}
		serr = storageError(err)
	}
	os.Remove(part)
	return "", serr
}

func (t *transfer) fetch(ctx context.Context) *saveError {
	for failures := 0; ; {
		before := t.offset
		err := t.request(ctx)
		if ctx.Err() != nil && err != nil {
			return &saveError{kind: cancelled}
		}
		var again transient
		if !errors.As(err, &again) {
			var serr *saveError
			errors.As(err, &serr)
			return serr
		}
		if t.offset > before {
			failures = 0
		}
		if failures++; failures > t.retry.Attempts {
			return &saveError{kind: failed, text: string(again)}
		}
		slog.Info("media download interrupted", "reason", string(again), "retry", failures, "at", t.offset)
		t.withdrawSpeed()
		select {
		case <-ctx.Done():
			return &saveError{kind: cancelled}
		case <-time.After(t.retry.delay(failures)):
		}
	}
}

// withdrawSpeed takes the speed off the display while nothing arrives.
func (t *transfer) withdrawSpeed() {
	if t.speed.reset() {
		t.progress(progress{t.offset, t.total, nil})
	}
}

// request sends one request, ranged when resuming, and writes its body. The error is
// a transient or a *saveError.
func (t *transfer) request(ctx context.Context) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	timer := time.AfterFunc(idleAfter, cancel)
	defer timer.Stop()

	// Asked for each time: the last link may have expired since.
	raw, err := t.link(ctx, t.path)
	if err != nil {
		var unreachable *domain.ProxyError
		if t.file != nil || errors.As(err, &unreachable) || ctx.Err() != nil {
			return transient("no download link")
		}
		return &saveError{kind: noLink, text: "no download link"}
	}
	plainHTTP := t.plainHTTP != nil && t.plainHTTP(ctx, t.path)
	u, err := url.Parse(raw)
	if err != nil || !allowed(u, plainHTTP) {
		return &saveError{kind: noLink, text: "the download link isn't an allowed address"}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, raw, nil)
	if err != nil {
		return &saveError{kind: noLink, text: "the download link isn't an allowed address"}
	}
	req.Header.Set("Accept-Encoding", "identity") // the bytes as stored, and their count
	ranged := t.file != nil && t.offset > 0 && t.resumable
	if ranged {
		req.Header.Set("Range", "bytes="+strconv.FormatUint(t.offset, 10)+"-")
		if t.validator != "" {
			req.Header.Set("If-Range", t.validator)
		}
	}
	resp, err := newClient(t.transport, plainHTTP).Do(req)
	if errors.Is(err, errInsecure) {
		return &saveError{kind: failed, text: errInsecure.Error()}
	}
	if err != nil {
		return transient(describe(err))
	}
	defer resp.Body.Close()
	timer.Stop()
	if done, err := t.accept(resp, ranged); done || err != nil {
		return err
	}
	return t.receive(ctx, resp.Body)
}

// accept takes the head of an answer. done: there is nothing left to receive.
func (t *transfer) accept(resp *http.Response, ranged bool) (done bool, err error) {
	s := resp.StatusCode
	switch {
	case s >= 500:
		return false, transient(fmt.Sprintf("the server answered %d", s))
	case t.file == nil && s/100 == 2:
		if err := os.MkdirAll(t.dir, 0o755); err != nil {
			return false, storageError(err)
		}
		t.name = fileName(resp.Header.Get("Content-Disposition"), t.filename)
		if t.file, err = createUnique(t.dir, t.name, partSuffix); err != nil {
			t.file = nil
			return false, storageError(err)
		}
		t.learn(resp)
		t.named(t.name)
	case t.file == nil:
		return false, &saveError{kind: refused, status: s}
	case s == http.StatusPartialContent && ranged:
		if start, ok := rangeStart(resp.Header); !ok || start != t.offset {
			// Not the bytes we asked for: start over without Range.
			t.resumable = false
			if err := t.restart(); err != nil {
				return false, err
			}
			return false, transient("unexpected Content-Range")
		}
		if total := fullLength(resp); total != nil {
			t.total = total
		}
	case s == http.StatusRequestedRangeNotSatisfiable && ranged && t.total != nil && *t.total == t.offset:
		return true, nil // the connection dropped after the last byte
	case s == http.StatusOK:
		// Range declined, or the file changed (If-Range): all of it again.
		if err := t.restart(); err != nil {
			return false, err
		}
		t.learn(resp)
	default:
		return false, &saveError{kind: refused, status: s}
	}
	return false, nil
}

func (t *transfer) learn(resp *http.Response) {
	t.total, t.validator, t.resumable = fullLength(resp), validator(resp.Header), acceptsRanges(resp)
}

// restart empties the part file to write it again from the first byte.
func (t *transfer) restart() error {
	if err := t.file.Truncate(0); err != nil {
		return storageError(err)
	}
	if _, err := t.file.Seek(0, io.SeekStart); err != nil {
		return storageError(err)
	}
	t.offset = 0
	return nil
}

type chunk struct {
	data []byte
	err  error
}

// read passes the body on in chunks. Each stays valid until the one after the next
// is asked for, so two buffers do.
func read(ctx context.Context, body io.Reader, out chan<- chunk) {
	bufs := [2][]byte{make([]byte, 64<<10), make([]byte, 64<<10)}
	for i := 0; ; i ^= 1 {
		n, err := body.Read(bufs[i])
		select {
		case out <- chunk{bufs[i][:n], err}:
		case <-ctx.Done():
			return
		}
		if err != nil {
			return
		}
	}
}

func (t *transfer) receive(ctx context.Context, body io.Reader) error {
	chunks := make(chan chunk)
	go read(ctx, body, chunks)
	stalled, idle := time.NewTimer(stallAfter), time.NewTimer(idleAfter)
	defer stalled.Stop()
	defer idle.Stop()
	for {
		var c chunk
		select {
		case <-ctx.Done():
			return transient("cancelled")
		case <-stalled.C:
			t.withdrawSpeed()
			continue
		case <-idle.C:
			return transient("no bytes in time")
		case c = <-chunks:
		}
		if len(c.data) > 0 {
			if _, err := t.file.Write(c.data); err != nil {
				return storageError(err)
			}
			t.offset += uint64(len(c.data))
			now := time.Now()
			t.speed.record(t.offset, now)
			if p := (progress{t.offset, t.total, t.speed.perSecond()}); t.throttle.due(p, now) {
				t.progress(p)
			}
			stalled.Reset(stallAfter)
			idle.Reset(idleAfter)
		}
		if c.err == io.EOF {
			break
		}
		if c.err != nil {
			return transient(describe(c.err))
		}
	}
	if t.total != nil && t.offset < *t.total {
		return transient("connection closed early")
	}
	t.progress(progress{t.offset, t.total, t.speed.perSecond()})
	return nil
}

// validator is a strong ETag, else Last-Modified: what If-Range may carry (RFC 9110
// §13.1.5 forbids weak tags there).
func validator(h http.Header) string {
	if e := strings.TrimSpace(h.Get("ETag")); e != "" && !strings.HasPrefix(e, "W/") {
		return e
	}
	return strings.TrimSpace(h.Get("Last-Modified"))
}

func acceptsRanges(resp *http.Response) bool {
	return resp.StatusCode == http.StatusPartialContent ||
		strings.EqualFold(strings.TrimSpace(resp.Header.Get("Accept-Ranges")), "bytes")
}

// fullLength is the size of the whole file: the Content-Length of a 200, the /total
// of a 206. nil if unknown.
func fullLength(resp *http.Response) *uint64 {
	if resp.StatusCode == http.StatusPartialContent {
		_, total, _ := strings.Cut(resp.Header.Get("Content-Range"), "/")
		if n, err := strconv.ParseUint(strings.TrimSpace(total), 10, 63); err == nil {
			return &n
		}
		return nil
	}
	if resp.ContentLength < 0 {
		return nil
	}
	n := uint64(resp.ContentLength)
	return &n
}

// rangeStart is the first byte of "Content-Range: bytes <start>-<end>/<total>".
func rangeStart(h http.Header) (uint64, bool) {
	rest, ok := strings.CutPrefix(strings.TrimSpace(h.Get("Content-Range")), "bytes ")
	start, _, dash := strings.Cut(rest, "-")
	n, err := strconv.ParseUint(strings.TrimSpace(start), 10, 63)
	return n, ok && dash && err == nil
}
