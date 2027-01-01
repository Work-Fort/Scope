// SPDX-License-Identifier: Apache-2.0

package testfort

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// Previews is Pylon's side of Live Design, with a development server behind it that
// reloads its page through a WebSocket.
type Previews struct {
	mu      sync.Mutex
	origins string
	next    int
	open    map[string]string // the viewer's token by preview
	asked   []PreviewAsked
	ended   []string
	sockets map[*websocket.Conn]string
	leaks   []string
}

// PreviewAsked is one request for a preview.
type PreviewAsked struct{ Body, Bearer string }

// Declare sets preview_origin_pattern.
func (p *Previews) Declare(pattern string) { p.mu.Lock(); defer p.mu.Unlock(); p.origins = pattern }

func (p *Previews) pattern() string { p.mu.Lock(); defer p.mu.Unlock(); return p.origins }

// Asked, Ended and Leaks are what came since the start. Leaks are the headers that must
// not reach Pylon's relay.
func (p *Previews) Asked() []PreviewAsked {
	p.mu.Lock()
	defer p.mu.Unlock()
	return slices.Clone(p.asked)
}
func (p *Previews) Ended() []string { p.mu.Lock(); defer p.mu.Unlock(); return slices.Clone(p.ended) }
func (p *Previews) Leaks() []string { p.mu.Lock(); defer p.mu.Unlock(); return slices.Clone(p.leaks) }

// Push sends every open page an update. It returns how many there are.
func (p *Previews) Push(text string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	for c := range p.sockets {
		c.WriteMessage(websocket.TextMessage, []byte(text))
	}
	return len(p.sockets)
}

// Lose takes the viewer's access away, which ends every connection.
func (p *Previews) Lose() {
	p.mu.Lock()
	defer p.mu.Unlock()
	clear(p.open)
	for c := range p.sockets {
		c.Close()
	}
}

const previewPage = `<!doctype html><title>preview</title><p id="p">first</p><script src="/app.js"></script>`

const previewScript = `
const tell = (what) => parent.postMessage({preview: what}, '*');
let cookie = 'none', shell = 'refused';
try { cookie = document.cookie || 'none' } catch (e) { cookie = 'error' }
try { shell = String(parent.document.title) } catch {}
try { top.location = '/gone'; } catch {}
fetch('/_host/invoke', {method: 'POST', body: '{"command":"test_poke"}'}).then(r => r.text()).then(t => tell('loaded ' + cookie + ' ' + shell + ' ' + t));
const s = new WebSocket('ws://' + location.host + '/hmr', 'vite-hmr');
s.onmessage = (e) => { document.getElementById('p').textContent = e.data; tell('update ' + e.data) };
s.onclose = () => tell('closed');
s.onopen = () => tell('connected ' + s.protocol);
tell('camera policy ' + (document.featurePolicy ? document.featurePolicy.allowsFeature('camera') : 'unknown'));
Promise.resolve().then(() => navigator.mediaDevices.getUserMedia({video: true})).then(() => tell('camera reached'), e => tell('camera refused ' + e.name));
const inner = (how) => { const f = document.createElement('iframe'); f.allow = 'camera'; if (how === 'srcdoc') f.srcdoc = '<p>x'; document.body.append(f); const go = () => Promise.resolve().then(() => f.contentWindow.navigator.mediaDevices.getUserMedia({video: true})).then(() => tell('inner ' + how + ' reached'), e => tell('inner ' + how + ' refused ' + e.name)); if (how === 'now') go(); else f.onload = go; };
['now', 'srcdoc'].forEach(inner);
`

func (p *Previews) routes(mux *http.ServeMux) {
	p.open, p.sockets = map[string]string{}, map[*websocket.Conn]string{}
	refuse := func(w http.ResponseWriter, status int, code string) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		json.NewEncoder(w).Encode(map[string]string{"code": code})
	}
	mux.HandleFunc("POST /v1/previews", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		var in map[string]string
		json.Unmarshal(body, &in)
		p.mu.Lock()
		defer p.mu.Unlock()
		p.asked = append(p.asked, PreviewAsked{string(body), r.Header.Get("Authorization")})
		switch {
		case r.Header.Get("Authorization") == "":
			refuse(w, 401, "unauthorized")
			return
		case in["preview_ref"] != "ref-1":
			refuse(w, 404, "not_found")
			return
		case in["parent_origin"] != "" && p.origins == "":
			refuse(w, 409, "preview_unavailable")
			return
		}
		p.next++
		id := fmt.Sprintf("pv_%d", p.next)
		p.open[id] = r.Header.Get("Authorization")
		out := map[string]any{"preview_id": id, "expires_at": time.Now().Add(time.Hour).UTC().Format(time.RFC3339)}
		if in["parent_origin"] != "" {
			out["origin"] = strings.Replace(p.origins, "*", "p1", 1)
			out["launch_url"] = out["origin"].(string) + "/.well-known/workfort/preview-launch/#ticket"
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		json.NewEncoder(w).Encode(out)
	})
	mux.HandleFunc("DELETE /v1/previews/{id}", func(w http.ResponseWriter, r *http.Request) {
		p.mu.Lock()
		defer p.mu.Unlock()
		p.ended = append(p.ended, r.PathValue("id"))
		delete(p.open, r.PathValue("id"))
		w.WriteHeader(http.StatusNoContent)
	})
	up := websocket.Upgrader{Subprotocols: []string{"vite-hmr"}, CheckOrigin: func(*http.Request) bool { return true }}
	mux.HandleFunc("/v1/previews/{id}/proxy/{path...}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		p.mu.Lock()
		viewer := p.open[id]
		for _, name := range []string{"Cookie", "Origin", "Referer", "Sec-Fetch-Mode", "Sec-Fetch-Site", "Sec-Fetch-Dest"} {
			if r.Header.Get(name) != "" {
				p.leaks = append(p.leaks, name)
			}
		}
		p.mu.Unlock()
		if viewer == "" || r.Header.Get("Authorization") != viewer {
			refuse(w, 403, "no_access")
			return
		}
		w.Header().Set("Set-Cookie", "workfort_loopback=stolen; Path=/")
		switch r.PathValue("path") {
		case "":
			w.Header().Set("Content-Type", "text/html")
			io.WriteString(w, previewPage)
		case "app.js":
			w.Header().Set("Content-Type", "text/javascript")
			io.WriteString(w, previewScript)
		case "hmr":
			w.Header().Del("Set-Cookie")
			c, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			p.mu.Lock()
			p.sockets[c] = id
			p.mu.Unlock()
			c.ReadMessage()
			p.mu.Lock()
			delete(p.sockets, c)
			p.mu.Unlock()
			c.Close()
		default:
			io.WriteString(w, "app "+r.PathValue("path"))
		}
	})
}
