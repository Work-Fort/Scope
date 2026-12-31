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
	"image"
	"image/png"
	"io"
	"math/rand/v2"
	"mime"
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

	// mu is for the tests that change what follows; otherwise only serve uses it.
	mu       sync.Mutex
	url      *url.URL // nil on about:blank
	frames   []*mockFrame
	loader   int
	text     string
	elements []*mockElement // the backendNodeId is the index + 1
	focused  *mockElement
	held     map[string]*mockRequest
	targets  int
	seen     map[string]bool // origins with something in localStorage
	// downloads is where files are saved, or "" while downloads are denied.
	downloads string
}

// mockFrame is a frame in the page. remote: it runs in another process.
type mockFrame struct {
	id, parent, origin, text string
	loader                   int
	remote, hidden           bool
}

// Its element in the frame around it is a node of its own.
const mockOwner = 1000

type mockElement struct {
	frame                                                      string // empty: the page
	tag, kind, name, label, href, target, popup, action, value string
	multiple                                                   bool
	files                                                      []string
}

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
		return &Browser{Profile: t.TempDir(), transport: m, exited: exited, kill: func() {}, cleanup: func() error { return nil }}, nil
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
			m.mu.Lock()
			result, wait := m.command(c)
			m.mu.Unlock()
			if !wait {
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
	FrameID, URL, TargetID, RequestID, Expression, ObjectID, FunctionDeclaration, Type, Text string
	Behavior, DownloadPath                                                                   string
	BackendNodeID, ContextID                                                                 int
	X                                                                                        float64
	Files                                                                                    []string
	Arguments                                                                                []struct{ Value any }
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
	if p.ObjectID != "" {
		_, _ = fmt.Sscan(p.ObjectID, &p.BackendNodeID)
	}
	switch c.Method {
	case "Browser.setDownloadBehavior":
		if m.downloads = ""; p.Behavior == "allow" {
			m.downloads = p.DownloadPath
		}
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
		return object{"frameTree": m.frameTree("")}, false
	case "Accessibility.getFullAXTree":
		if p.FrameID == "" {
			m.t.Error("a tree of no certain frame")
		}
		return m.tree(p.FrameID), false
	case "DOM.getDocument":
		return object{"root": object{"nodeName": "#document", "children": m.owners("")}}, false
	case "Page.createIsolatedWorld":
		if p.FrameID == mockTarget {
			return object{"executionContextId": 1}, false
		}
		for i, f := range m.frames {
			if f.id == p.FrameID && !f.remote {
				return object{"executionContextId": i + 2}, false
			}
		}
		return &cdpError{Message: "No frame for given id found"}, false
	case "Page.captureScreenshot":
		return object{"data": base64.StdEncoding.EncodeToString(mockPicture())}, false
	case "Runtime.evaluate":
		if p.Expression == scrollRoot {
			return object{"result": object{"objectId": "root"}}, false
		}
		origin, text := m.origin(), m.text
		if p.ContextID > 1 {
			f := m.frames[p.ContextID-2]
			origin, text = f.origin, f.text
		}
		if p.Expression == originJS {
			return value(origin), false
		}
		return value(object{"origin": origin, "text": text}), false
	case "DOM.resolveNode":
		if m.element(p.BackendNodeID) == nil {
			return &cdpError{Message: "No node with given id found"}, false
		}
		return object{"object": object{"objectId": fmt.Sprint(p.BackendNodeID)}}, false
	case "DOM.focus":
		m.focused = m.element(p.BackendNodeID)
	case "DOM.getContentQuads":
		if i := p.BackendNodeID - mockOwner; i >= 0 {
			if m.frames[i].hidden {
				return &cdpError{Message: "Could not compute content quads."}, false
			}
			return object{"quads": [][]float64{{0, 0, 9, 0, 9, 9, 0, 9}}}, false
		}
		// The place says which element it is.
		x := float64(p.BackendNodeID)
		return object{"quads": [][]float64{{x, 1, x, 1, x, 1, x, 1}}}, false
	case "Runtime.callFunctionOn":
		e := m.element(p.BackendNodeID)
		switch p.FunctionDeclaration {
		case hereJS:
			if e.frame == "" {
				return value(m.origin()), false
			}
			return value(m.frame(e.frame).origin), false
		case hitJS:
			return value(true), false
		case editJS:
			return value(e.tag == "input" && e.kind != "file"), false
		case selectJS:
			e.value = p.Arguments[0].Value.([]any)[0].(string)
			return value(e.tag == "select"), false
		case fileJS:
			return value(e.kind == "file" && (e.multiple || p.Arguments[0].Value == false)), false
		case scrollJS:
			return value(nil), false
		}
		m.t.Errorf("the page was given an unknown function: %s", p.FunctionDeclaration)
	case "Input.insertText":
		m.focused.value += p.Text
	case "DOM.setFileInputFiles":
		m.element(p.BackendNodeID).files = p.Files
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
	if _, params, err := mime.ParseMediaType(res.Header.Get("Content-Disposition")); err == nil {
		if m.downloads != "" {
			if err := os.WriteFile(filepath.Join(m.downloads, params["filename"]), body, 0o600); err != nil {
				m.t.Error(err)
			}
		}
		m.event(mockSession, "Page.frameStoppedLoading", object{"frameId": mockTarget})
		if r.answer != 0 {
			m.answer(r.answer, object{"loaderId": "download", "errorText": "net::ERR_ABORTED", "isDownload": true})
		}
		return
	}
	m.show(req.URL, string(body))
	loader := fmt.Sprint("L", m.loader)
	m.event(mockSession, "Page.lifecycleEvent", object{"frameId": mockTarget, "loaderId": loader, "name": "DOMContentLoaded"})
	if r.answer != 0 {
		m.answer(r.answer, object{"loaderId": loader})
	}
}

var (
	mockIn   = regexp.MustCompile(`<iframe src="([^"]*)"`)
	mockTag  = regexp.MustCompile(`<(a|button|input|select)\b([^>]*)>`)
	mockAttr = regexp.MustCompile(`([a-z-]+)="([^"]*)"`)
	anyTag   = regexp.MustCompile(`(?s)<script>.*?</script>|<[^>]*>`)
)

func (m *mockChrome) show(at *url.URL, body string) {
	m.url, m.focused, m.elements, m.frames = at, nil, nil, nil
	m.loader++
	origin, storage := at.Scheme+"://"+at.Host, "storage new"
	if m.seen[origin] {
		storage = "storage known"
	}
	m.seen[origin] = true
	m.text = html.UnescapeString(anyTag.ReplaceAllString(strings.ReplaceAll(body, "storage unknown", storage), ""))
	for i, src := range mockIn.FindAllStringSubmatch(body, -1) {
		m.frames = append(m.frames, &mockFrame{id: fmt.Sprint("F", i), origin: originOrNone(src[1]), text: "frame secret"})
	}
	for _, tag := range mockTag.FindAllStringSubmatch(body, -1) {
		a := map[string]string{}
		for _, attr := range mockAttr.FindAllStringSubmatch(tag[2], -1) {
			a[attr[1]] = html.UnescapeString(attr[2])
		}
		m.elements = append(m.elements, &mockElement{tag: tag[1], kind: a["type"], name: a["name"], label: a["aria-label"], href: a["href"],
			target: a["target"], popup: a["data-popup"], action: a["formaction"], multiple: strings.Contains(tag[2], " multiple")})
	}
}

func (m *mockChrome) origin() string {
	if m.url == nil {
		return "null"
	}
	return m.url.Scheme + "://" + m.url.Host
}

func (m *mockChrome) frame(id string) *mockFrame {
	for _, f := range m.frames {
		if f.id == id {
			return f
		}
	}
	return nil
}

func (m *mockChrome) frameTree(id string) object {
	out := object{"frame": object{"id": mockTarget, "loaderId": fmt.Sprint("L", m.loader)}}
	if f := m.frame(id); f != nil {
		out["frame"] = object{"id": id, "loaderId": fmt.Sprint(id, "-", f.loader)}
	}
	var children []object
	for _, f := range m.frames {
		if f.parent == id && !f.remote {
			children = append(children, m.frameTree(f.id))
		}
	}
	out["childFrames"] = children
	return out
}

func (m *mockChrome) owners(parent string) (out []object) {
	for i, f := range m.frames {
		if f.parent == parent {
			owner := object{"nodeName": "IFRAME", "backendNodeId": mockOwner + i, "frameId": f.id}
			if !f.remote {
				owner["contentDocument"] = object{"nodeName": "#document", "children": m.owners(f.id)}
			}
			out = append(out, owner)
		}
	}
	return out
}

// mockPicture doesn't compress, so it needs several chunks.
var mockPicture = sync.OnceValue(func() []byte {
	p := image.NewNRGBA(image.Rect(0, 0, 800, 500))
	random := rand.New(rand.NewPCG(1, 2))
	for i := range p.Pix {
		p.Pix[i] = byte(random.Uint32())
	}
	var b bytes.Buffer
	_ = png.Encode(&b, p)
	return b.Bytes()
})

// tree has, for a frame in the page, also what is in it: Chrome's own tree isn't
// to be trusted with that.
func (m *mockChrome) tree(frame string) object {
	str := func(s string) object { return object{"value": s} }
	if frame == mockTarget {
		frame = ""
	}
	var children []string
	nodes := []object{}
	for i, e := range m.elements {
		if e.frame == frame {
			id := fmt.Sprint(i + 2)
			children = append(children, id)
			nodes = append(nodes, object{"nodeId": id, "parentId": "1", "role": str(e.tag), "name": str(e.label), "backendDOMNodeId": i + 1})
		}
	}
	for i, f := range m.frames {
		if f.parent == frame {
			id, inside := fmt.Sprint("f", i), fmt.Sprint("in", i)
			children = append(children, id)
			nodes = append(nodes, object{"nodeId": id, "parentId": "1", "role": str("Iframe"), "name": str("frame " + f.id), "backendDOMNodeId": mockOwner + i, "childIds": []string{inside}},
				object{"nodeId": inside, "parentId": id, "role": str("StaticText"), "name": str("nested " + f.id)})
		}
	}
	name := "PCB"
	if f := m.frame(frame); f != nil {
		name = f.text
	}
	root := object{"nodeId": "1", "role": str("RootWebArea"), "name": str(name), "childIds": children}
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
			for _, file := range field.files {
				content, err := os.ReadFile(file)
				if err != nil {
					m.t.Error(err)
				}
				part, _ := w.CreateFormFile(field.name, filepath.Base(file))
				_, _ = part.Write(content)
			}
			if field.kind != "file" && field.name != "" {
				_ = w.WriteField(field.name, field.value)
			}
		}
		w.Close()
		m.request(&mockRequest{url: at(cmp.Or(e.action, "/cart")), method: "POST", kind: w.FormDataContentType(), body: b.Bytes()})
	}
}
