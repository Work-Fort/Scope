// SPDX-License-Identifier: Apache-2.0

package androiddevice

import (
	"bytes"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/Work-Fort/Scope/go/scope/internal/testfort"
)

// probe is a service UI that runs what the test asks for, in the shell's page and
// with a service's rights. A release build's WebView has no debugger.
const probe = `
export const manifest = { name: 'probe', label: 'Probe', route: '/probe', display: 'nav' };
function mount(el, props) {
  el.innerHTML = '<h2>Probe is mounted</h2><label>Parity file <input id="parity-file" type="file"></label><video id="parity-video" width="300" muted playsinline></video><p id="parity-out"></p>';
  if (window.__parity) return;
  window.__parity = true;
  (async () => {
    for (;;) {
      try {
        const job = await (await fetch(props.apiBase + '/next')).json();
        if (!job) continue;
        let out;
        try { out = { ok: (await (new Function('return (async () => {' + job.js + '\n})()'))()) ?? null }; }
        catch (e) { out = { error: String(e) }; }
        await fetch(props.apiBase + '/result', { method: 'POST', body: JSON.stringify({ id: job.id, ...out }) });
      } catch { await new Promise((r) => setTimeout(r, 500)); }
    }
  })();
}
function unmount(el) { el.innerHTML = ''; }
export async function init() {}
export async function get() { return () => ({ mount, unmount, manifest }); }
`

type job struct {
	ID int    `json:"id"`
	JS string `json:"js"`
}

type result struct {
	ID    int             `json:"id"`
	OK    json.RawMessage `json:"ok"`
	Error string          `json:"error"`
}

type subscriber struct {
	service, bearer string
	frames          chan string
}

// fort is testfort with the UIs of real services, the probe, `sudo` requests in
// Flow, and links to files in a public HTTPS storage.
type fort struct {
	*testfort.Fort
	front   *http.Server
	port    string
	jobs    chan job
	results chan result

	mu          sync.Mutex
	next        int
	subscribers map[*subscriber]bool
	sudo        map[string][]byte // item → request
	answers     map[string]string // item → "approve" or "reject" and the body
	signed      map[string]string // file → storage link
	redirects   map[string]int
	callbacks   []string
	foreign     string
	secrets     map[string]bool
}

// realUI is where the UI of a real service comes from: SCOPE_PARITY_UI_FLOW and so
// on. Only GET /ui/ goes there; the test's API answers everything else.
func realUI(name string) string {
	return strings.TrimRight(os.Getenv("SCOPE_PARITY_UI_"+strings.ToUpper(name)), "/")
}

func newFort(t *testing.T) *fort {
	f := &fort{Fort: testfort.New(t), jobs: make(chan job), results: make(chan result, 8), subscribers: map[*subscriber]bool{},
		sudo: map[string][]byte{}, answers: map[string]string{}, signed: map[string]string{}, redirects: map[string]int{}, secrets: map[string]bool{}}
	inner, _ := url.Parse(f.URL)
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_, f.port, _ = net.SplitHostPort(ln.Addr().String())
	// Android lets the app use plain HTTP to localhost only, by this name.
	f.URL = "http://localhost:" + f.port

	rest := httputil.NewSingleHostReverseProxy(inner)
	mux := http.NewServeMux()
	mux.Handle("/", rest)
	mux.HandleFunc("GET /authorize", func(w http.ResponseWriter, r *http.Request) { f.authorize(t, w, r, inner.String()) })
	mux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		// A sign-in page has to be on https or on this machine, and the app doesn't open
		// this machine's addresses in the browser. So the Custom Tab gets a page on https,
		// and the test takes the link on to f.authorize.
		send(w, map[string]any{"issuer": f.URL, "authorization_endpoint": os.Getenv("SCOPE_PARITY_PRIVATE_URL") + "/ui/health", "token_endpoint": f.URL + "/token"})
	})
	mux.HandleFunc("GET /api/services", f.services)
	mux.HandleFunc("GET /sf/ui/{file...}", f.ui(t, "sharkfin"))
	mux.HandleFunc("GET /sf/notifications/subscribe", f.subscribe("sharkfin"))
	mux.HandleFunc("GET /sf/api/v1/notifications/subscribe", f.subscribe("sharkfin"))
	for _, name := range []string{"flow", "hive", "combine"} {
		mux.HandleFunc("GET /svc/"+name+"/ui/{file...}", f.ui(t, name))
		mux.HandleFunc("/svc/"+name+"/", http.NotFound)
	}
	mux.HandleFunc("GET /svc/flow/v1/notifications/subscribe", f.subscribe("flow"))
	mux.HandleFunc("GET /svc/flow/v1/items", f.items)
	mux.HandleFunc("GET /svc/flow/v1/items/{item}", func(w http.ResponseWriter, r *http.Request) {
		send(w, map[string]any{"id": r.PathValue("item"), "fields": map[string]any{}})
	})
	mux.HandleFunc("GET /svc/flow/v1/items/{item}/attachments", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		send(w, []any{map[string]any{"filename": digest(f.sudo[r.PathValue("item")]) + ".json", "url": "/media/" + r.PathValue("item")}})
	})
	mux.HandleFunc("GET /svc/flow/media/{item}", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		w.Write(f.sudo[r.PathValue("item")])
	})
	mux.HandleFunc("POST /svc/flow/v1/items/{item}/{answer}", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		defer f.mu.Unlock()
		f.answers[r.PathValue("item")] = r.PathValue("answer") + " " + string(body)
		delete(f.sudo, r.PathValue("item"))
		send(w, map[string]any{})
	})
	mux.HandleFunc("GET /svc/probe/ui/remoteEntry.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript")
		io.WriteString(w, probe)
	})
	mux.HandleFunc("GET /svc/probe/next", func(w http.ResponseWriter, r *http.Request) {
		select {
		case j := <-f.jobs:
			send(w, j)
		case <-time.After(15 * time.Second):
			send(w, nil)
		case <-r.Context().Done():
		}
	})
	mux.HandleFunc("POST /svc/probe/result", func(w http.ResponseWriter, r *http.Request) {
		var got result
		json.NewDecoder(r.Body).Decode(&got)
		f.results <- got
	})
	mux.HandleFunc("GET /svc/probe/file/{name}", func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.redirects[r.PathValue("name")]++
		http.Redirect(w, r, f.signed[r.PathValue("name")], http.StatusFound)
	})
	mux.HandleFunc("GET /foreign", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, foreignPage, r.URL.Query().Get("target"))
	})
	mux.HandleFunc("POST /foreign", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		defer f.mu.Unlock()
		f.foreign = string(body)
	})
	f.front = &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.keep(strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		mux.ServeHTTP(w, r)
	})}
	go f.front.Serve(ln)
	t.Cleanup(func() { f.front.Close() })
	return f
}

// foreignPage is another website in the phone's browser that knows our address.
const foreignPage = `<title>Foreign page</title><h1>Foreign page</h1><script>
const target = %q, out = {};
const limit = (p) => Promise.race([p, new Promise((r) => setTimeout(() => r('no answer'), 4000))]);
const load = (tag, src) => limit(new Promise((r) => { const e = document.createElement(tag);
  e.onload = () => r('loaded'); e.onerror = () => r('refused'); e.src = src; document.body.append(e); }));
(async () => {
  out.fetch = await limit(fetch(target + '/', { credentials: 'include' }).then((r) => 'read ' + r.status, () => 'refused'));
  out.invoke = await limit(fetch(target + '/_host/invoke', { method: 'POST', body: '{"command":"android_state"}' }).then((r) => 'read ' + r.status, () => 'refused'));
  out.image = await load('img', target + '/favicon.svg');
  out.script = await load('script', target + '/remoteEntry.js');
  out.socket = await limit(new Promise((r) => { const s = new WebSocket(target.replace('http', 'ws') + '/ws/shell', ['workfort-loopback']);
    s.onopen = () => r('open'); s.onerror = () => r('refused'); }));
  out.control = await limit(fetch('/api/theme').then((r) => 'read ' + r.status));
  await fetch('/foreign', { method: 'POST', body: JSON.stringify(out) });
  document.body.append('Finished');
})();
</script>`

func send(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

func digest(b []byte) string { s := sha256.Sum256(b); return hex.EncodeToString(s[:]) }

// keep remembers a secret, to look for it in the log later.
func (f *fort) keep(secret string) {
	if len(secret) < 6 {
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.secrets[secret] = true
}

// authorize shows a sign-in page in place of redirecting at once.
func (f *fort) authorize(t *testing.T, w http.ResponseWriter, r *http.Request, inner string) {
	c := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := c.Get(inner + "/authorize?" + r.URL.RawQuery)
	if err != nil {
		t.Error(err)
		return
	}
	resp.Body.Close()
	good := resp.Header.Get("Location")
	u, _ := url.Parse(good)
	f.keep(u.Query().Get("code"))
	q := u.Query()
	q.Set("state", "someone-elses")
	bad := *u
	bad.RawQuery = q.Encode()
	f.mu.Lock()
	f.callbacks = append(f.callbacks, good)
	f.mu.Unlock()
	w.Header().Set("Content-Type", "text/html")
	// Two halves, because Chrome doesn't tell uiautomator what is on a page.
	fmt.Fprintf(w, `<meta name="viewport" content="width=device-width"><title>Test sign-in</title>
<style>body{margin:0}a{display:block;height:45vh;font-size:3em;background:#cfc}a+a{background:#fcc}</style><a href="%s">Allow sign-in</a><a href="%s">Wrong state</a>`,
		strings.ReplaceAll(good, "&", "&amp;"), strings.ReplaceAll(bad.String(), "&", "&amp;"))
}

func (f *fort) services(w http.ResponseWriter, r *http.Request) {
	entry := func(name, label, base string, more map[string]any) map[string]any {
		e := map[string]any{"name": name, "label": label, "route": "/" + name, "base_url": f.URL + base, "ui": true, "connected": true, "enabled": true}
		for k, v := range more {
			e[k] = v
		}
		return e
	}
	sounds := map[string]any{"default": "/ui/sounds/default.wav", "urgent": "/ui/sounds/urgent.wav", "critical": "/ui/sounds/critical.wav"}
	send(w, map[string]any{
		"ceremony_origins": []any{map[string]any{"id": "keys", "origin": "https://example.com", "rp_id": "example.com", "revision": "7"}},
		"services": []any{
			entry("sharkfin", "Chat", "/sf", map[string]any{"route": "/chat", "notification_path": "/notifications/subscribe", "notification_sounds": sounds}),
			entry("flow", "Flow", "/svc/flow", map[string]any{"notification_path": "/v1/notifications/subscribe"}),
			entry("hive", "Hive", "/svc/hive", nil),
			entry("combine", "Combine", "/svc/combine", nil),
			entry("probe", "Probe", "/svc/probe", nil),
		}})
}

// ui passes on the files of a real service's UI. They need no sign-in.
func (f *fort) ui(t *testing.T, name string) http.HandlerFunc {
	client := &http.Client{Timeout: 20 * time.Second}
	if cert := os.Getenv("SCOPE_PARITY_CERT"); cert != "" {
		pair, err := tls.LoadX509KeyPair(cert, os.Getenv("SCOPE_PARITY_KEY"))
		if err != nil {
			t.Fatal(err)
		}
		client.Transport = &http.Transport{TLSClientConfig: &tls.Config{Certificates: []tls.Certificate{pair}}}
	}
	var cache sync.Map
	return func(w http.ResponseWriter, r *http.Request) {
		if r.PathValue("file") == "health" {
			send(w, map[string]any{"name": name, "status": "ok"})
			return
		}
		type file struct {
			kind string
			body []byte
		}
		v, ok := cache.Load(r.PathValue("file"))
		if !ok {
			resp, err := client.Get(realUI(name) + "/ui/" + r.PathValue("file"))
			if err != nil {
				http.Error(w, "unreachable", http.StatusBadGateway)
				return
			}
			defer resp.Body.Close()
			body, err := io.ReadAll(resp.Body)
			if err != nil || resp.StatusCode != http.StatusOK {
				http.Error(w, "no file", http.StatusNotFound)
				return
			}
			v = file{resp.Header.Get("Content-Type"), body}
			cache.Store(r.PathValue("file"), v)
		}
		w.Header().Set("Content-Type", v.(file).kind)
		w.Write(v.(file).body)
	}
}

func (f *fort) subscribe(service string) http.HandlerFunc {
	up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	return func(w http.ResponseWriter, r *http.Request) {
		c, err := up.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close()
		s := &subscriber{service, r.Header.Get("Authorization"), make(chan string, 16)}
		f.mu.Lock()
		f.subscribers[s] = true
		f.mu.Unlock()
		gone := make(chan struct{})
		go func() {
			defer close(gone)
			for {
				if _, _, err := c.ReadMessage(); err != nil {
					return
				}
			}
		}()
		defer func() { f.mu.Lock(); delete(f.subscribers, s); f.mu.Unlock() }()
		for {
			select {
			case m := <-s.frames:
				c.WriteMessage(websocket.TextMessage, []byte(m))
			case <-gone:
				return
			}
		}
	}
}

// notify sends a frame to a service's subscribers and says how many it has.
func (f *fort) notify(service string, frame map[string]any) (n int) {
	b, _ := json.Marshal(frame)
	f.mu.Lock()
	defer f.mu.Unlock()
	for s := range f.subscribers {
		if s.service == service {
			n++
			if frame != nil {
				s.frames <- string(b)
			}
		}
	}
	return n
}

func (f *fort) items(w http.ResponseWriter, r *http.Request) {
	items := []any{}
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.URL.Query().Get("subject_kind") == "workfort-remote-approval" && r.URL.Query().Get("offset") == "0" {
		for id, b := range f.sudo {
			items = append(items, map[string]any{"id": id, "updated_at": "2026-12-28T00:00:00Z",
				"subject": map[string]any{"kind": "workfort-remote-approval", "ref": digest(b), "digest": "sha256:" + digest(b)}})
		}
	}
	send(w, map[string]any{"items": items})
}

// ask puts a `sudo` request for a made-up machine into Flow.
func (f *fort) ask(item, command string) {
	b, _ := json.Marshal(map[string]any{"version": 1, "machine_id": "parity-machine", "id": "req-" + item, "host": "parity-machine",
		"requester": "parity-agent", "cwd": "/", "executable": "/usr/bin/true", "argv": []string{"true", command}, "warnings": []string{},
		"created_at": time.Now().UTC().Format(time.RFC3339), "expires_at": time.Now().Add(time.Hour).UTC().Format(time.RFC3339)})
	f.mu.Lock()
	f.sudo[item] = b
	f.mu.Unlock()
}

func (f *fort) answer(item string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.answers[item]
}

// eval runs the body of an async function in the page.
func (f *fort) eval(js string, out any) error {
	f.mu.Lock()
	f.next++
	id := f.next
	f.mu.Unlock()
	select {
	case f.jobs <- job{id, js}:
	case <-time.After(30 * time.Second):
		return fmt.Errorf("the probe doesn't run")
	}
	limit := time.After(45 * time.Second)
	for {
		select {
		case r := <-f.results:
			if r.ID != id {
				continue
			}
			if r.Error != "" {
				return fmt.Errorf("in the page: %s", r.Error)
			}
			if out == nil {
				return nil
			}
			return json.NewDecoder(bytes.NewReader(r.OK)).Decode(out)
		case <-limit:
			return fmt.Errorf("no answer from the page")
		}
	}
}

func b64(s string) []byte { b, _ := base64.StdEncoding.DecodeString(s); return b }
