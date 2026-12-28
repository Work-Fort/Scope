// SPDX-License-Identifier: Apache-2.0

package providersignin

import (
	"crypto/subtle"
	"html/template"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"sync"
	"time"
)

const (
	callbackPath = "/auth/callback"
	// workfortPort is of WorkFort's own sign-in, which must stay free for it.
	workfortPort = 16199
)

// listener waits on a free port of its own for one redirect of the browser.
type listener struct {
	redirect string
	back     chan *browser // the first redirect with the right state

	l     net.Listener
	srv   *http.Server
	state string
	once  sync.Once
	done  sync.WaitGroup
}

// browser is the tab that came back and waits for its page.
type browser struct {
	query url.Values
	page  chan [2]string
	shown chan struct{}
}

func (b *browser) reply(title, text string) {
	b.page <- [2]string{title, text}
	select {
	case <-b.shown:
	case <-time.After(2 * time.Second):
	}
}

func listen() (*listener, error) {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	port := l.Addr().(*net.TCPAddr).Port
	if port == workfortPort {
		// Again before the first one is closed, to get another port.
		first := l
		l, err = net.Listen("tcp", "127.0.0.1:0")
		first.Close()
		if err != nil {
			return nil, err
		}
		port = l.Addr().(*net.TCPAddr).Port
	}
	return &listener{redirect: "http://127.0.0.1:" + strconv.Itoa(port) + callbackPath, back: make(chan *browser, 1), l: l}, nil
}

// expect starts to answer. Requests with another state are refused and don't end the wait.
func (l *listener) expect(state string) {
	l.state = state
	l.srv = &http.Server{Handler: l, ReadHeaderTimeout: 5 * time.Second, MaxHeaderBytes: 8 << 10}
	l.done.Go(func() { l.srv.Serve(l.l) })
}

// close frees the port. A browser that waits for its page still gets it.
func (l *listener) close() {
	l.l.Close()
	l.done.Wait()
}

func (l *listener) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Connection", "close")
	if r.Method != http.MethodGet || r.URL.Path != callbackPath {
		http.NotFound(w, r)
		return
	}
	q := r.URL.Query()
	if subtle.ConstantTimeCompare([]byte(q.Get("state")), []byte(l.state)) != 1 {
		show(w, http.StatusBadRequest, "Sign-in not recognized", "This page doesn't belong to the current sign-in. Go back to WorkFort and try again.")
		return
	}
	first := false
	l.once.Do(func() { first = true })
	if !first {
		show(w, http.StatusBadRequest, "Already used", "This sign-in was already passed on to WorkFort.")
		return
	}
	b := &browser{query: q, page: make(chan [2]string, 1), shown: make(chan struct{})}
	defer close(b.shown)
	l.back <- b
	select {
	case p := <-b.page:
		show(w, http.StatusOK, p[0], p[1])
	case <-r.Context().Done():
	}
}

var pageTemplate = template.Must(template.New("").Parse(`<!doctype html><html lang="en"><head><meta charset="utf-8">` +
	`<meta name="viewport" content="width=device-width,initial-scale=1"><title>{{.Title}}</title><style>` +
	`body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,-apple-system,sans-serif;background:#0f1115;color:#e6e8eb}` +
	`main{max-width:28rem;padding:2rem;text-align:center}h1{font-size:1.25rem;margin:0 0 .75rem}p{margin:0;color:#a3a9b3;line-height:1.5}` +
	`</style></head><body><main><h1>{{.Title}}</h1><p>{{.Text}}</p></main></body></html>`))

func show(w http.ResponseWriter, status int, title, text string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	pageTemplate.Execute(w, struct{ Title, Text string }{title, text})
	if f, ok := w.(http.Flusher); ok {
		f.Flush()
	}
}
