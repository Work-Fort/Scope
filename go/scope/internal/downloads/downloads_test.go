// SPDX-License-Identifier: Apache-2.0

package downloads

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/domain"
)

const (
	attachment = "/forts/default/api/sharkfin/media/f"
	secret     = "sig=TOPSECRET"
	size       = 200_000
)

var content = func() []byte {
	b := make([]byte, size)
	for i := range b {
		b[i] = byte(i * 7 % 251)
	}
	return b
}()

// storageStub answers by the last path segment, as the Rust tests' stub does:
// drop: the first answer breaks off halfway. changed: the same, then another file.
// norange: the same, without Accept-Ranges. gone: the same, then 410. shifted: the
// same, then the wrong range. flaky: 503 first. stall: some bytes, then nothing.
type storageStub struct {
	*httptest.Server
	mu   sync.Mutex
	seen []*http.Request
}

func newStorage(t *testing.T) *storageStub {
	s := &storageStub{}
	s.Server = httptest.NewTLSServer(s)
	s.Config.ErrorLog = slog.NewLogLogger(slog.DiscardHandler, 0)
	t.Cleanup(s.Close)
	return s
}

func (s *storageStub) requests() []*http.Request {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.seen)
}

func (s *storageStub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	n := len(s.seen)
	s.seen = append(s.seen, r)
	s.mu.Unlock()
	mode := r.URL.Path[strings.LastIndexByte(r.URL.Path, '/')+1:]
	h, etag := w.Header(), `"v1"`
	if mode == "changed" && n > 0 {
		etag = `"v2"`
	}
	h.Set("ETag", etag)
	h.Set("Content-Disposition", "attachment; filename="+mode+".apk")
	h.Set("Set-Cookie", "track=1")
	if mode != "norange" {
		h.Set("Accept-Ranges", "bytes")
	}
	switch {
	case mode == "flaky" && n == 0:
		w.WriteHeader(503)
		return
	case mode == "gone" && n > 0:
		w.WriteHeader(410)
		return
	case mode == "stall":
		h.Set("Content-Length", fmt.Sprint(size))
		w.Write(content[:1000])
		http.NewResponseController(w).Flush()
		<-r.Context().Done()
		return
	case mode == "hop":
		http.Redirect(w, r, "/whole?"+secret, http.StatusFound)
		return
	case mode == "plain":
		http.Redirect(w, r, "http://storage.example/f?"+secret, http.StatusFound)
		return
	}
	start := 0
	if ir := r.Header.Get("If-Range"); mode != "norange" && (ir == "" || ir == etag) {
		fmt.Sscanf(r.Header.Get("Range"), "bytes=%d-", &start)
	}
	if mode == "shifted" && start > 0 {
		start--
	}
	rest := content[start:]
	h.Set("Content-Length", fmt.Sprint(len(rest)))
	if start > 0 {
		h.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, size-1, size))
		w.WriteHeader(206)
	}
	if n == 0 && mode != "flaky" && mode != "whole" {
		w.Write(rest[:len(rest)/2])
		http.NewResponseController(w).Flush()
		panic(http.ErrAbortHandler)
	}
	w.Write(rest)
}

type app struct {
	*Downloads
	t         *testing.T
	dir       string
	events    chan Snapshot
	announced chan [2]string
	links     chan string // paths that Link was asked for
	log       *bytes.Buffer
}

func newApp(t *testing.T, rt http.RoundTripper, link func() (string, error), attempts int) *app {
	a := &app{t: t, dir: t.TempDir(), events: make(chan Snapshot, 1000), announced: make(chan [2]string, 100),
		links: make(chan string, 100), log: &bytes.Buffer{}}
	before := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(a.log, nil)))
	a.Downloads = New(Options{
		Link: func(_ context.Context, path string) (string, error) {
			a.links <- path
			return link()
		},
		Transport: rt,
		Emit: func(event string, detail any) {
			if event != Event {
				t.Errorf("event %q", event)
			}
			a.events <- detail.(Snapshot)
		},
		Announce: func(title, body string) { a.announced <- [2]string{title, body} },
		Taskbar:  func(Taskbar) {},
		Dir:      func() (string, error) { return a.dir, nil },
		Reveal:   func(context.Context, string) error { return nil },
		Retry:    Retry{attempts, time.Millisecond, 5 * time.Millisecond},
	})
	t.Cleanup(func() {
		a.Close()
		slog.SetDefault(before)
		for _, leak := range []string{"TOPSECRET", "127.0.0.1", "storage.example"} {
			if strings.Contains(a.log.String(), leak) {
				t.Errorf("the log has %s: %s", leak, a.log)
			}
		}
	})
	return a
}

func (s *storageStub) app(t *testing.T, mode string, attempts int) *app {
	return newApp(t, s.Client().Transport, func() (string, error) { return s.URL + "/" + mode + "?" + secret, nil }, attempts)
}

func (a *app) invoke(command, args string) any {
	a.t.Helper()
	v, err := a.Invoke(context.Background(), command, json.RawMessage(args))
	if err != nil {
		a.t.Fatalf("%s: %v", command, err)
	}
	return v
}

func (a *app) start() uint64 {
	a.t.Helper()
	return a.invoke("start_media_download", `{"url":"`+attachment+`","filename":"given.bin"}`).(uint64)
}

// until returns the states of the newest download up to the one that fits.
func (a *app) until(fits func(Download) bool) (seen []Download) {
	a.t.Helper()
	limit := time.After(20 * time.Second)
	for {
		select {
		case s := <-a.events:
			if b, _ := json.Marshal(s); bytes.Contains(b, []byte("TOPSECRET")) {
				a.t.Fatalf("a signed address in %s", b)
			}
			seen = append(seen, s.Downloads[0])
			if fits(s.Downloads[0]) {
				return seen
			}
		case <-limit:
			a.t.Fatalf("no fitting event after %+v", seen)
		}
	}
}

func (a *app) end() Download {
	a.t.Helper()
	seen := a.until(func(d Download) bool { return d.State != Running })
	return seen[len(seen)-1]
}

func (a *app) wantFile(name string) {
	a.t.Helper()
	b, err := os.ReadFile(filepath.Join(a.dir, name))
	if err != nil || !bytes.Equal(b, content) {
		a.t.Errorf("%s: %d bytes, %v", name, len(b), err)
	}
	if got := names(a.t, a.dir); !slices.Equal(got, []string{name}) {
		a.t.Errorf("files: %q", got)
	}
}

func TestLifeOfADownload(t *testing.T) {
	s := newStorage(t)
	a := s.app(t, "drop", 3)
	id := a.start()
	if l := a.List().Downloads; len(l) != 1 || l[0].ID != id {
		t.Fatalf("listed at once: %+v", l)
	}
	seen := a.until(func(d Download) bool { return d.State == Finished })
	if seen[0].Name != nil || seen[0].State != Running {
		t.Errorf("first: %+v", seen[0])
	}
	named := slices.IndexFunc(seen, func(d Download) bool { return d.Name != nil && *d.Name == "drop.apk" })
	moved := slices.IndexFunc(seen, func(d Download) bool { return d.Downloaded > 0 })
	if named < 0 || named >= moved || num(seen[moved].Total) != size {
		t.Errorf("named %d, moved %d", named, moved)
	}
	last, path := seen[len(seen)-1], filepath.Join(a.dir, "drop.apk")
	if last.Path == nil || *last.Path != path || last.Downloaded != size || last.BytesPerSec != nil {
		t.Errorf("last: %+v", last)
	}
	a.wantFile("drop.apk")
	if got := <-a.announced; got != [2]string{"Download finished", path} {
		t.Error(got)
	}

	// Resumed with a fresh link, and without anything of ours.
	if len(a.links) != 2 || <-a.links != attachment {
		t.Error("a link for each connection")
	}
	reqs := s.requests()
	if len(reqs) != 2 || reqs[0].Header.Get("Range") != "" || reqs[1].Header.Get("If-Range") != `"v1"` ||
		!strings.HasPrefix(reqs[1].Header.Get("Range"), "bytes=") {
		t.Errorf("%d requests", len(reqs))
	}
	for _, r := range reqs {
		for _, h := range []string{"Cookie", "Authorization", "Referer", "Origin"} {
			if v := r.Header.Get(h); v != "" {
				t.Errorf("%s sent to the storage: %q", h, v)
			}
		}
	}

	args := fmt.Sprintf(`{"id":%d}`, id)
	reveal := func(args string) string {
		_, err := a.Invoke(context.Background(), "reveal_media_download", json.RawMessage(args))
		return fmt.Sprint(err)
	}
	if got := reveal(args); got != "<nil>" {
		t.Error(got)
	}
	if got := reveal(`{"id":99}`); got != "This download has no saved file" {
		t.Error(got)
	}
	a.opts.Reveal = func(context.Context, string) error { return errors.New("x") }
	if got := reveal(args); got != "Could not open the folder" {
		t.Error(got)
	}
	os.Remove(path)
	if got := reveal(args); got != "The file was moved or deleted" {
		t.Error(got)
	}
	if a.invoke("dismiss_media_download", args) != true || a.invoke("dismiss_media_download", args) != false {
		t.Error("dismiss")
	}
	if l := a.invoke("list_media_downloads", "{}").(Snapshot); len(l.Downloads) != 0 || l.Revision == 0 {
		t.Errorf("%+v", l)
	}
}

func TestFilesThatCannotBeResumedStartOver(t *testing.T) {
	for _, mode := range []string{"changed", "norange", "flaky", "shifted"} {
		s := newStorage(t)
		a := s.app(t, mode, 3)
		a.start()
		if d := a.end(); d.State != Finished {
			t.Errorf("%s: %+v", mode, d)
		}
		a.wantFile(mode + ".apk")
		if r := s.requests()[1].Header.Get("Range"); (r == "") != (mode == "norange" || mode == "flaky") {
			t.Errorf("%s: Range %q", mode, r)
		}
	}
}

func TestExpiredLinkFailsAtOnceAndCleansUp(t *testing.T) {
	s := newStorage(t)
	a := s.app(t, "gone", 3)
	id := a.start()
	if d := a.end(); d.State != Failed || d.Retryable || *d.Reason != "Link expired" {
		t.Errorf("%+v", d)
	}
	if got := <-a.announced; got != [2]string{"Download failed", "gone.apk: Link expired"} {
		t.Error(got)
	}
	if len(s.requests()) != 2 || len(names(t, a.dir)) != 0 || a.Retry(id) {
		t.Error("410 is not tried again, and the part file is removed")
	}
}

func TestCancel(t *testing.T) {
	a := newStorage(t).app(t, "stall", 3)
	id := a.start()
	a.until(func(d Download) bool { return d.Downloaded > 0 })
	if a.Dismiss(id) || a.Retry(id) || !a.Cancel(id) {
		t.Error("a running download can only be cancelled")
	}
	if d := a.end(); d.State != Cancelled || d.Path != nil {
		t.Errorf("%+v", d)
	}
	if a.Cancel(id) || len(names(t, a.dir)) != 0 {
		t.Error("already cancelled, nothing left")
	}
	a.start()
	a.until(func(d Download) bool { return d.Downloaded > 0 })
	a.Close()
	if len(names(t, a.dir)) != 0 || len(a.announced) != 0 {
		t.Error("closing leaves no unfinished file and announces nothing")
	}
	if _, err := a.Start(attachment, ""); err == nil {
		t.Error("started after closing")
	}
}

func TestRetryReplacesTheFailedOne(t *testing.T) {
	a := newStorage(t).app(t, "flaky", 0)
	id := a.start()
	if d := a.end(); d.State != Failed || !d.Retryable || *d.Reason != "Network error" {
		t.Errorf("%+v", d)
	}
	if got := <-a.announced; got != [2]string{"Download failed", "Network error"} {
		t.Error(got)
	}
	if a.invoke("retry_media_download", fmt.Sprintf(`{"id":%d}`, id)) != true {
		t.Fatal("no retry")
	}
	if d := a.end(); d.State != Finished || d.ID == id || len(a.List().Downloads) != 1 {
		t.Errorf("%+v", d)
	}
	a.wantFile("flaky.apk")
	if a.Retry(id) {
		t.Error("only once")
	}
}

func TestRedirects(t *testing.T) {
	s := newStorage(t)
	a := s.app(t, "hop", 0)
	a.start()
	if d := a.end(); d.State != Finished || *d.Name != "whole.apk" {
		t.Errorf("%+v", d)
	}
	if r := s.requests()[1]; r.Header.Get("Referer") != "" || r.Header.Get("Cookie") != "" {
		t.Errorf("the signed address or a cookie went along: %v", r.Header)
	}

	s = newStorage(t)
	a = s.app(t, "plain", 3)
	a.start()
	if d := a.end(); d.State != Failed || len(s.requests()) != 1 {
		t.Errorf("followed to plain http: %+v", d)
	}
}

func TestLinks(t *testing.T) {
	s := newStorage(t)
	for _, c := range []struct {
		link   string
		err    error
		asked  int
		reason string
	}{
		{"http://storage.example/f?" + secret, nil, 1, "File not available"},
		{"https://user:pw@storage.example/f?" + secret, nil, 1, "File not available"},
		{"", errors.New("no direct link " + secret), 1, "File not available"},
		{"", &domain.ProxyError{Status: 502, Text: "service unreachable"}, 3, "Network error"},
	} {
		a := newApp(t, s.Client().Transport, func() (string, error) { return c.link, c.err }, 2)
		a.start()
		if d := a.end(); d.State != Failed || *d.Reason != c.reason || len(a.links) != c.asked {
			t.Errorf("%q %v: %q after %d", c.link, c.err, *d.Reason, len(a.links))
		}
	}
	if len(s.requests()) != 0 {
		t.Error("asked the storage")
	}

	// An untrusted certificate.
	a := newApp(t, nil, func() (string, error) { return s.URL + "/whole?" + secret, nil }, 0)
	a.start()
	if d := a.end(); d.State != Failed || !strings.Contains(a.log.String(), "certificate not trusted") {
		t.Errorf("%+v %s", d, a.log)
	}
}

// onFort is an app whose attachment belongs to a fort on plain http, or on https.
func onFort(t *testing.T, plainHTTP bool, rt http.RoundTripper, link string) *app {
	a := newApp(t, rt, func() (string, error) { return link, nil }, 2)
	a.opts.PlainHTTP = func(_ context.Context, path string) bool {
		if path != attachment {
			t.Errorf("asked about %q", path)
		}
		return plainHTTP
	}
	return a
}

// newPlainStorage is a storage on plain http.
func newPlainStorage(t *testing.T) *storageStub {
	s := &storageStub{}
	s.Server = httptest.NewServer(s)
	s.Config.ErrorLog = slog.NewLogLogger(slog.DiscardHandler, 0)
	t.Cleanup(s.Close)
	return s
}

// TestPlainHTTPFortDownloadsFromPlainHTTPStorage: the user agreed to plain http when
// they signed in to the fort.
func TestPlainHTTPFortDownloadsFromPlainHTTPStorage(t *testing.T) {
	for mode, name := range map[string]string{"whole": "whole.apk", "drop": "drop.apk", "hop": "whole.apk"} {
		t.Run(mode, func(t *testing.T) {
			s := newPlainStorage(t)
			a := onFort(t, true, nil, s.URL+"/"+mode+"?"+secret)
			a.start()
			if d := a.end(); d.State != Finished {
				t.Fatalf("%+v %s", d, a.log)
			}
			a.wantFile(name)
			for _, r := range s.requests() {
				for _, h := range []string{"Cookie", "Authorization", "Referer", "Origin"} {
					if v := r.Header.Get(h); v != "" {
						t.Errorf("%s sent to the storage: %q", h, v)
					}
				}
			}
		})
	}
	t.Run("https storage", func(t *testing.T) {
		s := newStorage(t)
		a := onFort(t, true, s.Client().Transport, s.URL+"/whole?"+secret)
		a.start()
		if d := a.end(); d.State != Finished {
			t.Errorf("%+v", d)
		}
	})
}

// TestHTTPSFortRefusesPlainHTTPStorage: neither the link nor a redirect may leave https.
func TestHTTPSFortRefusesPlainHTTPStorage(t *testing.T) {
	plain := newPlainStorage(t)
	a := onFort(t, false, nil, plain.URL+"/whole?"+secret)
	a.start()
	if d := a.end(); d.State != Failed || *d.Reason != "File not available" {
		t.Errorf("a plain http link: %+v", d)
	}

	secure := httptest.NewTLSServer(http.RedirectHandler(plain.URL+"/whole?"+secret, http.StatusFound))
	t.Cleanup(secure.Close)
	a = onFort(t, false, secure.Client().Transport, secure.URL+"/f?"+secret)
	a.start()
	if d := a.end(); d.State != Failed || len(a.links) != 1 {
		t.Errorf("a redirect to plain http: %+v after %d links", d, len(a.links))
	}
	if n := len(plain.requests()); n != 0 {
		t.Errorf("%d requests over plain http", n)
	}
	if files := names(t, a.dir); len(files) != 0 {
		t.Errorf("files: %q", files)
	}
}

// TestUnsafeAddressesAreRefusedOnEveryFort: as the link, and as a redirect.
func TestUnsafeAddressesAreRefusedOnEveryFort(t *testing.T) {
	for _, plainHTTP := range []bool{false, true} {
		for _, to := range []string{"file:///etc/passwd", "file://storage.example/x", "javascript:alert(1)", "data:text/html,x",
			"ftp://storage.example/x", "http:///x", "http://user:pw@storage.example/x", "https://user:pw@storage.example/x"} {
			for _, redirect := range []bool{false, true} {
				link, requests := to, 0
				if redirect {
					link = "https://storage.example/f"
				}
				a := onFort(t, plainHTTP, roundTrip(func(r *http.Request) (*http.Response, error) {
					requests++
					return &http.Response{StatusCode: 302, Header: http.Header{"Location": {to}}, Body: http.NoBody, Request: r}, nil
				}), link)
				a.start()
				d := a.end()
				if want := map[bool]int{false: 0, true: 1}[redirect]; d.State != Failed || requests != want || len(a.links) != 1 {
					t.Errorf("%q, plain http %v, redirect %v: %+v after %d requests", to, plainHTTP, redirect, d, requests)
				}
			}
		}
	}
}

func TestInvokeRefuses(t *testing.T) {
	a := newStorage(t).app(t, "whole", 0)
	for _, c := range [][2]string{
		{"start_media_download", `{"url":"https://elsewhere.example/forts/x"}`}, {"start_media_download", `{"url":"//elsewhere.example/f"}`},
		{"start_media_download", `{"url":"/api/session"}`}, {"start_media_download", `{}`}, {"start_media_download", ``},
		{"cancel_media_download", `{}`}, {"reveal_media_download", `{"id":"/etc/passwd"}`}, {"retry_media_download", `{"id":-1}`},
		{"open", `{"id":1}`},
	} {
		if v, err := a.Invoke(context.Background(), c[0], json.RawMessage(c[1])); err == nil {
			t.Errorf("%v gave %v", c, v)
		}
	}
	if len(a.List().Downloads) != 0 {
		t.Error("something started")
	}
}

func TestNoFolder(t *testing.T) {
	a := newStorage(t).app(t, "whole", 0)
	a.opts.Dir = func() (string, error) { return "", errors.New("none") }
	a.start()
	if d := a.end(); *d.Reason != "Could not save the file" {
		t.Errorf("%+v", d)
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// The speed is measured, and withdrawn when bytes stop; a connection that stays
// silent is replaced. On a clock of its own.
func TestSpeedAndSilence(t *testing.T) {
	for mode, silence := range map[string]time.Duration{"quiet": 2 * stallAfter, "dead": 2 * idleAfter} {
		synctest.Test(t, func(t *testing.T) {
			requests := 0
			var seen []progress
			tr := &transfer{
				dir: t.TempDir(), path: attachment, filename: "f.bin", retry: DefaultRetry,
				link:     func(context.Context, string) (string, error) { return "https://storage.example/f", nil },
				named:    func(string) {},
				progress: func(p progress) { seen = append(seen, p) },
			}
			tr.transport = roundTrip(func(r *http.Request) (*http.Response, error) {
				requests++
				start := 0
				fmt.Sscanf(r.Header.Get("Range"), "bytes=%d-", &start)
				resp := &http.Response{StatusCode: 200, Header: http.Header{"Accept-Ranges": {"bytes"}}, ContentLength: size, Request: r}
				if start > 0 {
					resp.StatusCode = 206
					resp.Header.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, size-1, size))
					resp.Body = io.NopCloser(bytes.NewReader(content[start:]))
					return resp, nil
				}
				out, in := io.Pipe()
				resp.Body = out
				go func() {
					in.Write(content[:2000])
					time.Sleep(800 * time.Millisecond)
					in.Write(content[2000:4000])
					time.Sleep(silence)
					in.Write(content[4000:])
					in.Close()
				}()
				return resp, nil
			})
			path, serr := tr.run(t.Context())
			if serr != nil {
				t.Fatal(serr)
			}
			if b, _ := os.ReadFile(path); !bytes.Equal(b, content) {
				t.Errorf("%s: %d bytes", mode, len(b))
			}
			if want := map[string]int{"quiet": 1, "dead": 2}[mode]; requests != want {
				t.Errorf("%s: %d requests", mode, requests)
			}
			known := slices.IndexFunc(seen, func(p progress) bool { return p.speed != nil })
			if known < 1 || *seen[known].speed != 2500 || seen[known+1].speed != nil || seen[known+1].downloaded != 4000 {
				t.Errorf("%s: %+v", mode, seen)
			}
			time.Sleep(silence) // on the bubble's clock: lets the server's side end
		})
	}
}
