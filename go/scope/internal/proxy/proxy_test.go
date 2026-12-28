// SPDX-License-Identifier: Apache-2.0

package proxy

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestRules(t *testing.T) {
	for in, want := range map[string]bool{
		"/media/a/b.png?exp=1&sig=x": true, "/media/a?sig=x&exp=1": true,
		"/media/a?exp=1": false, "/media/a?exp=&sig=": false, "/media/?exp=1&sig=x": false, "/media/../a?exp=1&sig=x": false,
		"/media/%2e%2e/a?exp=1&sig=x": false, "/api/a?exp=1&sig=x": false,
	} {
		path, query, _ := strings.Cut(in, "?")
		if IsSignedMedia(path, query) != want {
			t.Errorf("signed media %s: want %v", in, want)
		}
	}
	for in, want := range map[string]bool{"a/b": false, "a/../b": true, "a/%2E./b": true, "a/%2e": true, "a/..b": false, "": false} {
		if HasDotSegment(in) != want {
			t.Errorf("dot segment %q: want %v", in, want)
		}
	}
	for in, want := range map[string]bool{"svc_1-a": true, "": false, "-a": false, "a.b": false, "a%2fb": false, strings.Repeat("a", 129): false} {
		if IsServiceRef(in) != want {
			t.Errorf("service ref %q: want %v", in, want)
		}
	}
}

// through runs a proxy in front of h.
func through(t *testing.T, l Limits, target Target, h http.HandlerFunc) string {
	backend := httptest.NewServer(h)
	t.Cleanup(func() { backend.CloseClientConnections(); backend.Close() })
	p := New(l)
	target.Base = backend.URL + "/base/"
	front := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		to := target
		to.Path, to.Query = r.URL.EscapedPath(), r.URL.RawQuery
		p.Forward(w, r, to)
	}))
	t.Cleanup(func() { front.CloseClientConnections(); front.Close() })
	return front.URL
}

func TestHeaders(t *testing.T) {
	var got http.Header
	url := through(t, DefaultLimits, Target{Bearer: "ours"}, func(w http.ResponseWriter, r *http.Request) {
		got = r.Header.Clone()
		got.Set("Path", r.URL.RequestURI())
		w.Header().Set("Set-Cookie", "stolen=1")
		w.Header().Set("Connection", "X-Hop")
		w.Header().Set("X-Hop", "1")
		w.Header().Set("ETag", `"e"`)
		w.WriteHeader(http.StatusTeapot)
	})
	r, _ := http.NewRequest("GET", url+"/a%2Fb?q=%20+&q=2", nil)
	for k, v := range map[string]string{"Authorization": "Bearer mine", "Cookie": "session=1", "Range": "bytes=0-1", "If-None-Match": `"e"`, "Connection": "X-Drop", "X-Drop": "1", "X-Keep": "1"} {
		r.Header.Set(k, v)
	}
	resp, err := http.DefaultTransport.RoundTrip(r)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	for k, want := range map[string]string{"Authorization": "Bearer ours", "Cookie": "", "Range": "bytes=0-1", "If-None-Match": `"e"`, "X-Drop": "", "X-Keep": "1", "Path": "/base/a%2Fb?q=%20+&q=2"} {
		if got.Get(k) != want {
			t.Errorf("request %s: %q, want %q", k, got.Get(k), want)
		}
	}
	if h := resp.Header; resp.StatusCode != 418 || h.Get("Set-Cookie") != "" || h.Get("X-Hop") != "" || h.Get("ETag") != `"e"` {
		t.Errorf("answer: %d %v", resp.StatusCode, h)
	}
}

// TestUploadStreams: the backend reads the first bytes while the caller still
// sends, and one that refuses early is heard.
func TestUploadStreams(t *testing.T) {
	first := make(chan struct{})
	url := through(t, DefaultLimits, Target{}, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/base/refuse" {
			w.Header().Set("Connection", "close")
			http.Error(w, "too large", http.StatusRequestEntityTooLarge)
			return
		}
		io.ReadFull(r.Body, make([]byte, 5))
		close(first)
		n, _ := io.Copy(io.Discard, r.Body)
		fmt.Fprint(w, n+5)
	})
	pr, pw := io.Pipe()
	go func() {
		io.WriteString(pw, "first")
		select {
		case <-first:
		case <-time.After(10 * time.Second):
			pw.CloseWithError(fmt.Errorf("the body was held back"))
			return
		}
		io.WriteString(pw, "rest")
		pw.Close()
	}()
	resp, err := http.Post(url+"/up", "application/octet-stream", pr)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := io.ReadAll(resp.Body); resp.StatusCode != 200 || string(b) != "9" {
		t.Errorf("%d %q", resp.StatusCode, b)
	}
	resp.Body.Close()
	resp, err = http.Post(url+"/refuse", "application/octet-stream", strings.NewReader(strings.Repeat("x", 20<<20)))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if b, _ := io.ReadAll(resp.Body); resp.StatusCode != 413 || !strings.Contains(string(b), "too large") {
		t.Errorf("an early refusal: %d %q", resp.StatusCode, b)
	}
}

func TestTimeouts(t *testing.T) {
	stop := make(chan struct{})
	defer close(stop)
	l := Limits{Connect: time.Second, Idle: 200 * time.Millisecond, Response: 200 * time.Millisecond, UploadResponse: 200 * time.Millisecond}
	url := through(t, l, Target{}, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/base/partial" {
			io.WriteString(w, "some")
			http.NewResponseController(w).Flush()
		} else {
			io.Copy(io.Discard, r.Body)
		}
		select {
		case <-stop:
		case <-r.Context().Done():
		}
	})
	for _, method := range []string{"GET", "POST"} {
		r, _ := http.NewRequest(method, url+"/silent", strings.NewReader("x"))
		r.Header.Set("Content-Type", "application/octet-stream")
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != 504 {
			t.Errorf("%s of a silent backend: %d", method, resp.StatusCode)
		}
	}
	resp, err := http.Get(url + "/partial")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if b, err := io.ReadAll(resp.Body); err == nil || string(b) != "some" {
		t.Errorf("a stalled answer looks complete: %q %v", b, err)
	}
}

func TestUnreachable(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close()
	w := httptest.NewRecorder()
	perr := New(DefaultLimits).Forward(w, httptest.NewRequest("GET", "/x", nil), Target{Base: "http://" + addr, Path: "/x", Bearer: "secret"})
	if perr == nil || w.Code != 502 || strings.Contains(w.Body.String(), addr) || strings.Contains(w.Body.String(), "secret") {
		t.Errorf("%v: %d %q", perr, w.Code, w.Body)
	}
}

func TestRedirectsAreTheCallers(t *testing.T) {
	url := through(t, DefaultLimits, Target{Bearer: "ours"}, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://storage.example/file?sig=1", http.StatusFound)
	})
	c, err := net.Dial("tcp", strings.TrimPrefix(url, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	io.WriteString(c, "GET /file HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n")
	resp, err := http.ReadResponse(bufio.NewReader(c), nil)
	if err != nil || resp.StatusCode != 302 || resp.Header.Get("Location") != "https://storage.example/file?sig=1" {
		t.Errorf("the file must come from the storage itself: %+v %v", resp, err)
	}
}
