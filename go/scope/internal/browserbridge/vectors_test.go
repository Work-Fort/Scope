// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/iotest"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

// These tests run the contract vectors of Work-Fort/Proto against this package:
// contract-tests/scope_browser_bridge_v1.json, whose description says what they mean.

type vectorMessage struct {
	ID        string
	Body      json.RawMessage
	BinaryHex string `json:"binary_hex"`
}

type vectorIframe struct {
	ID, Origin, Inside string
	Elements           []string
}

type vectors struct {
	ApprovedPaths []struct {
		RelativePath string `json:"relative_path"`
		Valid        bool
	} `json:"approved_paths"`
	Limits    map[string]int
	Requests  []vectorMessage
	Responses []vectorMessage
	Hellos    []struct {
		vectorMessage
		Accepted bool
		Limits   *struct {
			Request, Response uint32
			ScreenshotChunk   uint32 `json:"screenshot_chunk"`
		}
	}
	RequestChecks []struct {
		vectorMessage
		Code string
	} `json:"request_checks"`
	Framing []struct {
		ID, Frame       string
		Reads, Messages []string
		Error           string
		Incomplete      bool
	}
	Screenshots []struct {
		ID            string
		MaxBytes      uint32 `json:"max_bytes"`
		MaxChunkBytes uint32 `json:"max_chunk_bytes"`
		Chunks        []json.RawMessage
		Result        string
		PictureHex    string `json:"picture_hex"`
	}
	Sessions []struct {
		ID              string
		Capabilities    []string
		ApprovedOrigins []string `json:"approved_origins"`
		Files           map[string][]string
		MaxWaiting      int    `json:"max_waiting"`
		PageOrigin      string `json:"page_origin"`
		Elements        []string
		// Multiple are the fields that take several files.
		Multiple []string
		// Listing is in the order of Scope. Only what is in Files is approved.
		Listing       []json.RawMessage
		MaxFrameBytes int `json:"max_frame_bytes"`
		Iframes       map[string]vectorIframe
		Steps         []struct {
			Op                string
			SessionGeneration uint64 `json:"session_generation,string"`
			Request           json.RawMessage
			Error             string
			PageOrigin        string `json:"page_origin"`
			Iframe, Origin    string
			ApprovedOrigins   []string `json:"approved_origins"`
			Files             map[string][]string
			Sends             []json.RawMessage
		}
		Executed []string
		Open     bool
	}
	ScreenshotIframes []struct {
		ID              string
		PageOrigin      string   `json:"page_origin"`
		ApprovedOrigins []string `json:"approved_origins"`
		Iframes         []vectorIframe
		Shows           []string
	} `json:"screenshot_iframes"`
	UnknownValues []struct {
		vectorMessage
		Type, Code string
	} `json:"unknown_values"`
}

var loadVectors = sync.OnceValues(func() (v vectors, err error) {
	dir, err := exec.Command("go", "list", "-m", "-f", "{{.Dir}}", "github.com/Work-Fort/Proto").Output()
	if err != nil {
		return v, err
	}
	b, err := os.ReadFile(filepath.Join(strings.TrimSpace(string(dir)), "contract-tests", "scope_browser_bridge_v1.json"))
	if err != nil {
		return v, err
	}
	err = json.Unmarshal(b, &v)
	if err == nil && (len(v.Hellos) == 0 || len(v.RequestChecks) == 0 || len(v.Framing) == 0 || len(v.Screenshots) == 0 || len(v.Sessions) == 0 ||
		len(v.ScreenshotIframes) == 0 || len(v.UnknownValues) == 0 || len(v.Requests) == 0 || len(v.Responses) == 0) {
		err = errors.New("vectors are missing")
	}
	return v, err
})

func contract(t *testing.T) vectors {
	t.Helper()
	v, err := loadVectors()
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func codeNamed(t *testing.T, name string) ErrorCode {
	t.Helper()
	n, ok := browserv1.BrowserErrorCode_value[name]
	if !ok && name != "" {
		t.Fatal("no error code ", name)
	}
	return ErrorCode(n)
}

func fromHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func fromJSON[M browserv1.Message](t *testing.T, b []byte, m M) M {
	t.Helper()
	if err := browserv1.UnmarshalJSON(b, m); err != nil {
		t.Fatal(err)
	}
	return m
}

func TestContractLimits(t *testing.T) {
	want := map[string]int{"hello_frame": MaxHelloBytes, "request_frame": MaxRequestBytes, "response_frame": MaxResponseBytes,
		"screenshot_chunk": MaxScreenshotChunkBytes, "screenshot": MaxScreenshotBytes, "screenshot_side": MaxScreenshotSide, "request_id": MaxRequestID}
	got := contract(t).Limits
	for name, n := range want {
		if got[name] != n {
			t.Errorf("%s is %d, not %d", name, got[name], n)
		}
	}
	if len(got) != len(want) {
		t.Errorf("limits: %v", got)
	}
}

func TestContractMessages(t *testing.T) {
	v := contract(t)
	check := func(c vectorMessage, m, read browserv1.Message) {
		fromJSON(t, c.Body, m)
		var b bytes.Buffer
		if err := WriteMessage(&b, MaxResponseBytes, m); err != nil {
			t.Fatal(err)
		}
		if got := hex.EncodeToString(b.Bytes()[frameHeader:]); got != c.BinaryHex {
			t.Errorf("%s: wrote %s, want %s", c.ID, got, c.BinaryHex)
		}
		if err := ReadMessage(&b, MaxResponseBytes, read); err != nil || !browserv1.Equal(m, read) {
			t.Errorf("%s: read %v, %v; want %v", c.ID, read, err, m)
		}
	}
	for _, c := range v.Requests {
		r := &Request{}
		check(c, r, &Request{})
		if err := problem(r, r.GetSessionGeneration()); err != nil {
			t.Errorf("%s: %v", c.ID, err)
		}
	}
	for _, c := range v.Responses {
		check(c, &Response{}, &Response{})
	}
	for _, c := range v.Hellos {
		h := &Hello{}
		check(c.vectorMessage, h, &Hello{})
		got, err := AcceptHello(h)
		if (err == nil) != c.Accepted {
			t.Errorf("%s: %v", c.ID, err)
		}
		if c.Limits != nil && got != (Limits{c.Limits.Request, c.Limits.Response, c.Limits.ScreenshotChunk}) {
			t.Errorf("%s: limits %+v, want %+v", c.ID, got, *c.Limits)
		}
	}
}

func TestContractApprovedPaths(t *testing.T) {
	paths := contract(t).ApprovedPaths
	if len(paths) == 0 {
		t.Fatal("no paths")
	}
	valid := map[string]bool{}
	for _, c := range paths {
		valid[c.RelativePath] = c.Valid
	}
	for _, c := range paths {
		// As if this were the name of one file on the disk, and as the parts of a path.
		name := cleanName(c.RelativePath)
		if ok, known := valid[name]; known && !ok && name != "" && name != ".." || strings.ContainsAny(name, `/\`) {
			t.Errorf("%q is shown as %q", c.RelativePath, name)
		}
		if first, rel, inside := strings.Cut(c.RelativePath, "/"); c.Valid {
			if !inside {
				rel = fileItself
			}
			if got := (SharedItem{path: "/home/user/" + first}).display(rel); got != c.RelativePath {
				t.Errorf("%q is shown as %q", c.RelativePath, got)
			}
		}
	}
}

func TestContractRequestChecks(t *testing.T) {
	v := contract(t)
	check := func(id string, r *Request, code string) {
		var got ErrorCode
		if err := problem(r, 7); err != nil {
			got = err.Code
			if !err.NotExecuted {
				t.Errorf("%s: a refused request may have done something", id)
			}
		}
		if want := codeNamed(t, code); got != want {
			t.Errorf("%s: %v, want %v", id, got, want)
		}
	}
	for _, c := range v.RequestChecks {
		check(c.ID, fromJSON(t, c.Body, &Request{}), c.Code)
	}
	for _, c := range v.UnknownValues {
		if strings.HasSuffix(c.Type, "Request") {
			r := &Request{}
			if err := browserv1.Unmarshal(fromHex(t, c.BinaryHex), r); err != nil {
				t.Fatal(err)
			}
			check(c.ID, r, c.Code)
		}
	}
}

// reads gives each part to a Read of its own.
type reads [][]byte

func (r *reads) Read(p []byte) (int, error) {
	for len(*r) > 0 && len((*r)[0]) == 0 {
		*r = (*r)[1:]
	}
	if len(*r) == 0 {
		return 0, io.EOF
	}
	n := copy(p, (*r)[0])
	(*r)[0] = (*r)[0][n:]
	return n, nil
}

func TestContractFraming(t *testing.T) {
	limits := map[string]uint32{"hello": MaxHelloBytes, "request": MaxRequestBytes, "response": MaxResponseBytes}
	for _, c := range contract(t).Framing {
		var parts reads
		for _, r := range c.Reads {
			parts = append(parts, fromHex(t, r))
		}
		whole := bytes.Join(parts, nil)
		for name, r := range map[string]io.Reader{"as given": &parts, "byte by byte": iotest.OneByteReader(bytes.NewReader(whole)), "at once": bytes.NewReader(whole)} {
			got := []string{}
			var err error
			for err == nil {
				var b []byte
				if b, err = ReadFrame(r, limits[c.Frame]); err == nil {
					got = append(got, hex.EncodeToString(b))
				}
			}
			var code ErrorCode
			switch {
			case errors.Is(err, ErrFrameTooLarge):
				code = CodeFrameTooLarge
			case errors.Is(err, ErrEmptyFrame):
				code = CodeInvalidRequest
			}
			if !slices.Equal(got, c.Messages) || code != codeNamed(t, c.Error) || errors.Is(err, io.ErrUnexpectedEOF) != c.Incomplete {
				t.Errorf("%s, %s: %d messages and %v; want %d, %q, incomplete %v", c.ID, name, len(got), err, len(c.Messages), c.Error, c.Incomplete)
			}
		}
	}
}

func TestContractScreenshots(t *testing.T) {
	for _, c := range contract(t).Screenshots {
		a := &Assembler{Request: &browserv1.BrowserScreenshotAction{MaxBytes: c.MaxBytes}, MaxChunk: c.MaxChunkBytes}
		got := "incomplete"
		for _, raw := range c.Chunks {
			if bytes.Contains(raw, []byte(`"error"`)) {
				got = "dropped" // Do returns the error, and no picture
				continue
			}
			whole, err := a.Add(fromJSON(t, raw, &browserv1.BrowserScreenshotChunk{}))
			if err != nil {
				got = "refused"
				if a.data != nil {
					t.Errorf("%s: still has a picture", c.ID)
				}
			} else if whole {
				got = "complete"
			}
		}
		if got != c.Result || got == "complete" && hex.EncodeToString(a.data) != c.PictureHex {
			t.Errorf("%s: %s with %x, want %s with %s", c.ID, got, a.data, c.Result, c.PictureHex)
		}
	}
}

// stage is a real tab on a mock browser that shows what a vector says.
type stage struct {
	t      *testing.T
	chrome *mockChrome
	tab    *tab
	grants *Grants
	grant  string
	files  files
	path   string
}

func newStage(t *testing.T) *stage {
	st := &stage{t: t, path: filepath.Join(t.TempDir(), "board.zip")}
	if err := os.WriteFile(st.path, []byte("PK"), 0o600); err != nil {
		t.Fatal(err)
	}
	var err error
	if st.grants, err = OpenGrants(t.Context(), &memory{}, nil); err != nil {
		t.Fatal(err)
	}
	g, err := st.grants.Create(t.Context(), NewGrant{Origins: []string{"https://nobody.example"}, Control: UntilRevoked()})
	if err != nil {
		t.Fatal(err)
	}
	st.grant = g.ID
	st.newTab()
	return st
}

func (st *stage) newTab() {
	browser, err := launchMock(st.t)(st.t.Context())
	if err != nil {
		st.t.Fatal(err)
	}
	st.chrome = browser.transport.(*mockChrome)
	st.tab, err = openTab(st.t.Context(), browser.transport, tabPolicy{
		origin:  func(o string) bool { return st.grants.allowsOrigin(st.grant, o) },
		popup:   func(string) bool { return false },
		file:    func(id, o string) (string, error) { return st.files.resolve(st.grant, id, o) },
		blocked: func(Blocked) {},
	})
	if err != nil {
		st.t.Fatal(err)
	}
	st.t.Cleanup(st.tab.cdp.close)
}

func (st *stage) approve(origins []string, approvals map[string][]string) {
	st.grants.mu.Lock()
	g := st.grants.grants[st.grant]
	g.Origins = origins // also "null" and "", which nobody can approve
	st.grants.grants[st.grant] = g
	st.grants.mu.Unlock()
	info, err := os.Lstat(st.path)
	if err != nil {
		st.t.Fatal(err)
	}
	items := []SharedItem{}
	for id, origins := range approvals {
		items = append(items, SharedItem{ID: id, Origins: origins, path: st.path, info: info})
	}
	st.files.of(st.grant).Set(items)
}

// load shows a new document; the tab knows its elements by the refs given here.
func (st *stage) load(origin string, elements, multiple []string, iframes []vectorIframe) {
	u, err := url.Parse(origin)
	if err != nil {
		st.t.Fatal(err)
	}
	m := st.chrome
	m.mu.Lock()
	defer m.mu.Unlock()
	m.url, m.elements, m.frames = u, nil, nil
	m.loader++
	add := func(frame, loader string, refs []string) {
		for _, ref := range refs {
			m.elements = append(m.elements, &mockElement{frame: frame, tag: "input", kind: "file", multiple: slices.Contains(multiple, ref)})
			n := node{frame, loader, int64(len(m.elements))}
			if frame == "" {
				n.frame = mockTarget
			}
			st.tab.refs[ref], st.tab.refOf[n] = n, ref
		}
	}
	tree := func(id string) string {
		return m.frameTree(id)["frame"].(object)["loaderId"].(string)
	}
	add("", tree(""), elements)
	for _, f := range iframes {
		m.frames = append(m.frames, &mockFrame{id: f.ID, parent: f.Inside, origin: f.Origin, loader: m.loader})
		add(f.ID, tree(f.ID), f.Elements)
	}
}

// puppet is the real tab up to the moment where an action would touch the page;
// what happens then is for the vector to say.
type puppet struct {
	*tab
	touched  chan string
	complete chan *Error
}

func (p *puppet) perform(ctx context.Context, r *Request) (*result, error) {
	run, err := p.tab.admit(ctx, r)
	if err != nil {
		return nil, err
	}
	if len(filesOf(r.GetUploadApprovedFile())) > 1 { // only the field itself says that it takes them
		if err := run(&result{}); err != nil {
			return nil, err
		}
	}
	p.touched <- r.GetRequestId()
	select {
	case err := <-p.complete:
		if err != nil {
			return nil, err
		}
		return &result{}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

type nowhere struct{ io.Reader }

func (nowhere) Write(p []byte) (int, error) { return len(p), nil }
func (nowhere) Close() error                { return nil }

// TestContractSessions steps through each vector with the broker's own functions,
// instead of the goroutines that call them in Serve.
func TestContractSessions(t *testing.T) {
	for _, c := range contract(t).Sessions {
		t.Run(c.ID, func(t *testing.T) {
			t.Parallel()
			st := newStage(t)
			st.approve(c.ApprovedOrigins, c.Files)
			var s *Session
			var sm *stream
			var p *puppet
			var acting chan struct{} // closed when the running action has ended
			executed := []string{}
			// The files of the vector exist only here: their sizes are beyond any disk.
			listed := []*browserv1.BrowserApprovedFile{}
			for _, raw := range c.Listing {
				listed = append(listed, fromJSON(t, raw, &browserv1.BrowserApprovedFile{}))
			}
			list := func(_ context.Context, after position, yield func(*browserv1.BrowserApprovedFile, position) bool) error {
				shared := st.files.of(st.grant)
				for i, f := range listed {
					shared.mu.Lock()
					gone := shared.find(f.GetFileId()) == nil
					shared.mu.Unlock()
					if i >= after.seq && !gone && !yield(f, position{seq: i + 1}) {
						return nil
					}
				}
				return nil
			}
			// The cursors of the vector are made up: ours stand in for them.
			cursors := map[string]string{}
			idle := func() {
				if acting != nil {
					within(t, "the action", acting)
					acting = nil
				}
			}
			for i, step := range c.Steps {
				switch step.Op {
				case "open":
					idle()
					if s == nil || s.ended != nil {
						if s != nil {
							st.newTab()
						}
						p = &puppet{st.tab, make(chan string), make(chan *Error)}
						s = newSession(st.grants, st.grant, p)
						s.maxQueue = c.MaxWaiting
						s.shared = func() fileSource { return list }
						if c.MaxFrameBytes != 0 {
							s.maxFrame = c.MaxFrameBytes
						}
						s.allowed = func() (out []Capability) {
							for _, name := range c.Capabilities {
								out = append(out, Capability(browserv1.BrowserCapability_value[name]))
							}
							return out
						}
					}
					s.Resume()
					iframes := []vectorIframe{}
					for id, f := range c.Iframes {
						f.ID = id
						iframes = append(iframes, f)
					}
					st.load(c.PageOrigin, c.Elements, c.Multiple, iframes)
					st.grants.mu.Lock()
					g := st.grants.grants[st.grant]
					if g.Generation >= step.SessionGeneration {
						t.Fatal("the generation is already", g.Generation)
					}
					g.Generation = step.SessionGeneration - 1
					st.grants.grants[st.grant] = g
					st.grants.mu.Unlock()
					sm = &stream{conn: nowhere{}, ledger: map[string]bool{}}
					sm.ctx, sm.cancel = context.WithCancel(t.Context())
					if err := s.open(sm); err != nil {
						t.Fatal(err)
					}
					h, ok := sm.out[0].(*Hello)
					if _, err := AcceptHello(h); !ok || err != nil || h.GetSessionGeneration() != step.SessionGeneration {
						t.Fatalf("the hello is %v: %v", sm.out[0], err)
					}
					sm.out = sm.out[1:]
				case "request":
					r := fromJSON(t, step.Request, &Request{})
					if a := r.GetListApprovedFiles(); cursors[a.GetCursor()] != "" {
						a.Cursor = cursors[a.GetCursor()]
					}
					b, err := browserv1.Marshal(r)
					if err != nil {
						t.Fatal(err)
					}
					s.handle(sm, b)
				case "start":
					s.mu.Lock()
					cut := s.busy && sm.running == nil // what was cancelled may need a moment
					s.mu.Unlock()
					if cut {
						idle()
					}
					s.mu.Lock()
					next := s.take(sm)
					s.mu.Unlock()
					if next == nil {
						break
					}
					ended := make(chan struct{})
					acting = ended
					go func() {
						defer close(ended)
						s.do(sm, next)
					}()
					select {
					case id := <-p.touched:
						executed = append(executed, id)
					case <-ended:
						acting = nil
					case <-time.After(patience):
						t.Fatal("nothing happens")
					}
				case "complete":
					if step.PageOrigin != "" {
						st.load(step.PageOrigin, nil, nil, nil)
					}
					s.mu.Lock()
					isRunning := sm.running != nil
					s.mu.Unlock()
					if isRunning {
						var err *Error
						if step.Error != "" {
							err = fail(codeNamed(t, step.Error), "as the vector says")
						}
						p.complete <- err
					}
					idle()
				case "load_iframe":
					st.chrome.mu.Lock()
					f := st.chrome.frame(step.Iframe)
					f.origin = step.Origin
					f.loader += 1000
					st.chrome.mu.Unlock()
				case "set_approvals":
					st.approve(step.ApprovedOrigins, step.Files)
				case "stop":
					s.Stop()
				case "close_target":
					s.end(errTabClosed())
				case "disconnect":
					sm.cancel()
					s.mu.Lock()
					s.drop(sm)
					sm.closing = true
					s.stream = nil
					s.mu.Unlock()
				default:
					t.Fatal("unknown step ", step.Op)
				}
				s.mu.Lock()
				sent := sm.out
				sm.out = nil
				s.mu.Unlock()
				if len(sent) != len(step.Sends) {
					t.Fatalf("step %d (%s) sends %v, want %s", i, step.Op, sent, step.Sends)
				}
				for j, raw := range step.Sends {
					want := fromJSON(t, raw, &Response{})
					got := browserv1.Clone(sent[j].(*Response))
					if e := got.GetError(); e != nil {
						if e.Message == "" || strings.Contains(e.Message, "://") || strings.Contains(e.Message, st.path) {
							t.Errorf("step %d: the message is %q", i, e.Message)
						}
						e.Message = ""
					}
					if page := got.GetApprovedFiles(); page.GetNextCursor() != "" && want.GetApprovedFiles().GetNextCursor() != "" {
						cursors[want.GetApprovedFiles().NextCursor] = page.NextCursor
						page.NextCursor = want.GetApprovedFiles().NextCursor
					}
					if !browserv1.Equal(got, want) {
						t.Errorf("step %d (%s) sends %v, want %v", i, step.Op, got, want)
					}
				}
			}
			if !slices.Equal(executed, c.Executed) || sm.closing == c.Open {
				t.Errorf("executed %v, open %v; want %v, %v", executed, !sm.closing, c.Executed, c.Open)
			}
		})
	}
}

// TestContractScreenshotIframes: Scope can't leave a frame out for sure, so there
// is a picture only when it would show every frame.
func TestContractScreenshotIframes(t *testing.T) {
	for _, c := range contract(t).ScreenshotIframes {
		t.Run(c.ID, func(t *testing.T) {
			st := newStage(t)
			st.approve(c.ApprovedOrigins, nil)
			st.load(c.PageOrigin, nil, nil, c.Iframes)
			shot, err := st.tab.screenshot(t.Context(), &browserv1.BrowserScreenshotAction{})
			if len(c.Shows) == len(c.Iframes) {
				if err != nil || len(shot.data) == 0 {
					t.Error("no picture:", err)
				}
				return
			}
			var e *Error
			if !errors.As(err, &e) || e.Code != CodeOriginApprovalRequired || !e.NotExecuted || shot != nil {
				t.Errorf("got %v, %v", shot, err)
			}
			// A frame without a layout shows nothing.
			for _, f := range st.chrome.frames {
				f.hidden = !slices.Contains(c.Shows, f.id)
			}
			if _, err := st.tab.screenshot(t.Context(), &browserv1.BrowserScreenshotAction{}); err != nil {
				t.Error("no picture although the frames are hidden:", err)
			}
			// Nobody knows the website of a frame in another process.
			st.chrome.frames = []*mockFrame{{id: "remote", origin: c.PageOrigin, remote: true}}
			if _, err := st.tab.screenshot(t.Context(), &browserv1.BrowserScreenshotAction{}); CodeOf(err) != CodeOriginApprovalRequired {
				t.Error("a frame in another process:", err)
			}
		})
	}
}
