// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
)

// mockChrome is a transport with a browser behind it that is just good enough for
// the portal of pcb_proof_test.go: it loads its pages over HTTP, holds requests
// for Fetch, and has forms, links and popups. It runs no JavaScript.
type mockChrome struct {
	t    *testing.T
	http *http.Client
	in   chan cdpMessage // from the bridge
	out  chan []byte
	gone chan struct{}
	once sync.Once

	// Only serve uses these.
	url      *url.URL // nil on about:blank
	loader   int
	text     string
	elements []*mockElement // the backendNodeId is the index + 1
	focused  *mockElement
	held     map[string]*mockRequest
	targets  int
	seen     map[string]bool // origins with something in localStorage
}

type mockElement struct{ tag, kind, name, label, href, target, popup, action, value, file string }

type mockRequest struct {
	url, method, kind string
	body              []byte
	answer            int64 // the ID of the Page.navigate behind it
}

const mockTarget, mockSession = "T1", "S1"

func launchMock(t *testing.T) func(context.Context) (*Browser, error) {
	return func(context.Context) (*Browser, error) {
		jar, _ := cookiejar.New(nil)
		m := &mockChrome{t: t, in: make(chan cdpMessage, 100), out: make(chan []byte, 1000), gone: make(chan struct{}), held: map[string]*mockRequest{},
			seen: map[string]bool{}, http: &http.Client{Jar: jar, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
		go m.serve()
		exited := make(chan struct{})
		close(exited)
		return &Browser{transport: m, exited: exited, kill: func() {}, cleanup: func() error { return nil }}, nil
	}
}

func (m *mockChrome) Close() error { m.once.Do(func() { close(m.gone) }); return nil }

func (m *mockChrome) Send(b []byte) error {
	var c cdpMessage
	if err := json.Unmarshal(b, &c); err != nil {
		return err
	}
	select {
	case m.in <- c:
		return nil
	case <-m.gone:
		return io.EOF
	}
}

func (m *mockChrome) Receive() ([]byte, error) {
	select {
	case b := <-m.out:
		return b, nil
	case <-m.gone:
		return nil, io.EOF
	}
}

func (m *mockChrome) put(c cdpMessage) {
	b, _ := json.Marshal(c)
	select {
	case m.out <- b:
	case <-m.gone:
	}
}

func (m *mockChrome) event(session, method string, params any) {
	p, _ := json.Marshal(params)
	m.put(cdpMessage{SessionID: session, Method: method, Params: p})
}

func (m *mockChrome) answer(id int64, result any) {
	r, _ := json.Marshal(result)
	m.put(cdpMessage{ID: id, Result: r})
}

func (m *mockChrome) serve() {
	for {
		select {
		case c := <-m.in:
			if result, wait := m.command(c); !wait {
				if e, ok := result.(*cdpError); ok {
					m.put(cdpMessage{ID: c.ID, Error: e})
				} else {
					m.answer(c.ID, result)
				}
			}
		case <-m.gone:
			return
		}
	}
}

type mockParams struct {
	URL, TargetID, RequestID, Expression, ObjectID, FunctionDeclaration, Type, Text string
	BackendNodeID                                                                   int
	X                                                                               float64
	Files                                                                           []string
	Arguments                                                                       []struct{ Value any }
}

func (m *mockChrome) element(id int) *mockElement {
	if id < 1 || id > len(m.elements) {
		return nil
	}
	return m.elements[id-1]
}

// command does what one CDP command says. wait: the answer comes later.
func (m *mockChrome) command(c cdpMessage) (result any, wait bool) {
	var p mockParams
	if err := json.Unmarshal(c.Params, &p); err != nil {
		m.t.Errorf("%s: %v", c.Method, err)
	}
	value := func(v any) object { return object{"result": object{"value": v}} }
	switch c.Method {
	case "Target.createTarget":
		m.targets++
		return object{"targetId": fmt.Sprintf("T%d", m.targets)}, false
	case "Target.attachToTarget":
		return object{"sessionId": mockSession}, false
	case "Target.closeTarget":
		if p.TargetID == mockTarget {
			m.event("", "Target.detachedFromTarget", object{"sessionId": mockSession})
		}
	case "Page.navigate":
		m.request(&mockRequest{url: p.URL, method: "GET", answer: c.ID})
		return nil, true
	case "Fetch.continueRequest":
		if r := m.held[p.RequestID]; r != nil {
			delete(m.held, p.RequestID)
			m.load(r)
		}
	case "Fetch.failRequest":
		if r := m.held[p.RequestID]; r != nil {
			delete(m.held, p.RequestID)
			if r.answer != 0 {
				m.answer(r.answer, object{"errorText": "net::ERR_ABORTED"})
			}
		}
	case "Page.getFrameTree":
		origin := "://"
		if m.url != nil {
			origin = m.url.Scheme + "://" + m.url.Host
		}
		return object{"frameTree": object{"frame": object{"loaderId": fmt.Sprint("L", m.loader), "securityOrigin": origin}}}, false
	case "Accessibility.getFullAXTree":
		return m.tree(), false
	case "Page.createIsolatedWorld":
		return object{"executionContextId": 1}, false
	case "Page.captureScreenshot":
		return object{"data": base64.StdEncoding.EncodeToString(append([]byte("\x89PNG\r\n\x1a\n"), make([]byte, MaxScreenshotChunkBytes)...))}, false
	case "Runtime.evaluate":
		if p.Expression == scrollRoot {
			return object{"result": object{"objectId": "root"}}, false
		}
		return value(m.text), false
	case "DOM.resolveNode":
		if m.element(p.BackendNodeID) == nil {
			return &cdpError{Message: "No node with given id found"}, false
		}
		return object{"object": object{"objectId": fmt.Sprint(p.BackendNodeID)}}, false
	case "DOM.focus":
		m.focused = m.element(p.BackendNodeID)
	case "DOM.getContentQuads":
		// The place says which element it is.
		x := float64(p.BackendNodeID)
		return object{"quads": [][]float64{{x, 1, x, 1, x, 1, x, 1}}}, false
	case "Runtime.callFunctionOn":
		var id int
		_, _ = fmt.Sscan(p.ObjectID, &id)
		e := m.element(id)
		switch p.FunctionDeclaration {
		case hitJS:
			return value(true), false
		case editJS:
			return value(e.tag == "input" && e.kind != "file"), false
		case selectJS:
			e.value = p.Arguments[0].Value.([]any)[0].(string)
			return value(e.tag == "select"), false
		case fileJS:
			return value(e.kind == "file"), false
		case scrollJS:
			return value(nil), false
		}
		m.t.Errorf("the page was given an unknown function: %s", p.FunctionDeclaration)
	case "Input.insertText":
		m.focused.value += p.Text
	case "DOM.setFileInputFiles":
		m.element(p.BackendNodeID).file = p.Files[0]
	case "Input.dispatchMouseEvent":
		if p.Type == "mouseReleased" {
			m.click(m.element(int(p.X)))
		}
	}
	return object{}, false
}

// request holds a document's request for Fetch.
func (m *mockChrome) request(r *mockRequest) {
	id := newID("")
	m.held[id] = r
	m.event(mockSession, "Fetch.requestPaused", object{"requestId": id, "frameId": mockTarget, "request": object{"url": r.url, "method": r.method}})
}

func (m *mockChrome) load(r *mockRequest) {
	req, err := http.NewRequest(r.method, r.url, bytes.NewReader(r.body))
	if err != nil {
		m.t.Error(err)
		return
	}
	req.Header.Set("Content-Type", r.kind)
	res, err := m.http.Do(req)
	if err != nil {
		m.t.Error(err)
		return
	}
	defer res.Body.Close()
	if to, err := res.Location(); err == nil {
		m.request(&mockRequest{url: to.String(), method: "GET", answer: r.answer})
		return
	}
	body, _ := io.ReadAll(res.Body)
	m.show(req.URL, string(body))
	loader := fmt.Sprint("L", m.loader)
	m.event(mockSession, "Page.lifecycleEvent", object{"frameId": mockTarget, "loaderId": loader, "name": "DOMContentLoaded"})
	if r.answer != 0 {
		m.answer(r.answer, object{"loaderId": loader})
	}
}

var (
	mockTag  = regexp.MustCompile(`<(a|button|input|select)\b([^>]*)>`)
	mockAttr = regexp.MustCompile(`([a-z-]+)="([^"]*)"`)
	anyTag   = regexp.MustCompile(`(?s)<script>.*?</script>|<[^>]*>`)
)

func (m *mockChrome) show(at *url.URL, body string) {
	m.url, m.focused, m.elements = at, nil, nil
	m.loader++
	origin, storage := at.Scheme+"://"+at.Host, "storage new"
	if m.seen[origin] {
		storage = "storage known"
	}
	m.seen[origin] = true
	m.text = html.UnescapeString(anyTag.ReplaceAllString(strings.ReplaceAll(body, "storage unknown", storage), ""))
	for _, tag := range mockTag.FindAllStringSubmatch(body, -1) {
		a := map[string]string{}
		for _, attr := range mockAttr.FindAllStringSubmatch(tag[2], -1) {
			a[attr[1]] = html.UnescapeString(attr[2])
		}
		m.elements = append(m.elements, &mockElement{tag: tag[1], kind: a["type"], name: a["name"], label: a["aria-label"], href: a["href"],
			target: a["target"], popup: a["data-popup"], action: a["formaction"]})
	}
}

func (m *mockChrome) tree() object {
	str := func(s string) object { return object{"value": s} }
	var children []string
	nodes := []object{}
	for i, e := range m.elements {
		id := fmt.Sprint(i + 2)
		children = append(children, id)
		nodes = append(nodes, object{"nodeId": id, "parentId": "1", "role": str(e.tag), "name": str(e.label), "backendDOMNodeId": i + 1})
	}
	root := object{"nodeId": "1", "role": str("RootWebArea"), "name": str("PCB"), "childIds": children}
	return object{"nodes": append([]object{root}, nodes...)}
}

func (m *mockChrome) click(e *mockElement) {
	at := func(ref string) string {
		u, err := m.url.Parse(ref)
		if err != nil {
			m.t.Error(err)
			return ""
		}
		return u.String()
	}
	popup := e.popup
	if e.target == "_blank" {
		popup = e.href
	}
	switch {
	case popup != "":
		m.targets++
		id := fmt.Sprintf("T%d", m.targets)
		m.event(mockSession, "Page.windowOpen", object{"url": at(popup)})
		m.event("", "Target.attachedToTarget", object{"sessionId": "S" + id, "waitingForDebugger": true,
			"targetInfo": object{"targetId": id, "type": "page", "openerId": mockTarget, "url": ""}})
	case e.href != "":
		m.request(&mockRequest{url: at(e.href), method: "GET"})
	case e.kind == "submit":
		var b bytes.Buffer
		w := multipart.NewWriter(&b)
		for _, field := range m.elements {
			if field.file != "" {
				content, err := os.ReadFile(field.file)
				if err != nil {
					m.t.Error(err)
				}
				part, _ := w.CreateFormFile(field.name, filepath.Base(field.file))
				_, _ = part.Write(content)
			} else if field.name != "" {
				_ = w.WriteField(field.name, field.value)
			}
		}
		w.Close()
		m.request(&mockRequest{url: at(cmp.Or(e.action, "/cart")), method: "POST", kind: w.FormDataContentType(), body: b.Bytes()})
	}
}
