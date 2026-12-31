// SPDX-License-Identifier: Apache-2.0

//go:build desktop && (linux || darwin || windows)

package main

import (
	"cmp"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"maps"
	"mime"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/Work-Fort/Scope/go/scope/internal/browserbridge"
	"github.com/Work-Fort/Scope/go/scope/internal/devicebridge"
	"github.com/Work-Fort/Scope/go/scope/internal/nativemessaging"
	"github.com/Work-Fort/Scope/go/scope/internal/wire"
	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

// sharedTabs are the tabs that the user shares from their own browsers. Each browser
// profile has a connection of its own with at most one tab.
type sharedTabs struct {
	generations generations
	lessee      func(localID string) string
	// changed: what waits for the user may be another. It is called without a lock, also
	// during an event of a bridge, so it must not wait for anything.
	changed func()

	mu   sync.Mutex
	byID map[string]*sharedTab
}

func newSharedTabs(generationsPath string, lessee func(string) string) *sharedTabs {
	return &sharedTabs{generations: generations{path: generationsPath}, lessee: lessee, changed: func() {}, byID: map[string]*sharedTab{}}
}

// sharedTab is one share, from the user's click until its end.
type sharedTab struct {
	// id is ours: the extension's could come twice.
	id, shareID string
	bridge      *nativemessaging.Bridge

	// deciding is held over a whole change of the policy, so that none gets lost. Take
	// it before mu, and never during an event of the bridge.
	deciding sync.Mutex

	mu      sync.Mutex
	policy  nativemessaging.Policy
	files   map[string]tabFile
	blocked *nativemessaging.Blocked
	// at is the website that the tab showed when the extension last told, or "".
	at    string
	live  *tabStream
	ended bool
}

// tabCapabilities are what sharing a tab allows an agent to whom the user lends it.
// A file still needs an approval of its own, and so does every other website, unless the
// user allows them all (ApproveAnyOrigin).
var tabCapabilities = nativemessaging.Capabilities{
	wire.BrowserCapabilitySnapshot, wire.BrowserCapabilityScreenshot, wire.BrowserCapabilityNavigate, wire.BrowserCapabilityClick,
	wire.BrowserCapabilityType, wire.BrowserCapabilitySelect, wire.BrowserCapabilityScroll, wire.BrowserCapabilityUploadApproved, wire.BrowserCapabilityWait,
}

func (s *sharedTabs) list() (out []devicebridge.LocalDevice) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, id := range slices.Sorted(maps.Keys(s.byID)) {
		out = append(out, browserDevice(id, tabLabel, true))
	}
	return out
}

// get is nil for a share that has ended.
func (s *sharedTabs) get(id string) *sharedTab {
	s.mu.Lock()
	t := s.byID[id]
	s.mu.Unlock()
	if t != nil {
		t.mu.Lock()
		defer t.mu.Unlock()
		if t.ended {
			return nil
		}
	}
	return t
}

func (s *sharedTabs) forget(t *sharedTab) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.byID, t.id)
}

// connect serves one browser until it disconnects or ctx ends.
func (s *sharedTabs) connect(ctx context.Context, conn net.Conn) error {
	x := &extension{tabs: s}
	x.bridge = nativemessaging.NewBridge(conn, conn, x, x)
	return x.bridge.Run(ctx)
}

// extension is what one connection tells, and the files it asks for.
type extension struct {
	tabs   *sharedTabs
	bridge *nativemessaging.Bridge

	mu  sync.Mutex
	tab *sharedTab
}

func (x *extension) shared() *sharedTab {
	x.mu.Lock()
	defer x.mu.Unlock()
	return x.tab
}

// stream is the one of this generation, or nil.
func (x *extension) stream(generation uint64) *tabStream {
	t := x.shared()
	if t == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.live == nil || t.live.generation != generation {
		return nil
	}
	return t.live
}

func (x *extension) Shared(m nativemessaging.Share) {
	t := &sharedTab{id: "tab_" + rand.Text(), shareID: m.ShareID, bridge: x.bridge, at: m.TargetOrigin, files: map[string]tabFile{},
		policy: nativemessaging.Policy{Capabilities: slices.Clone(tabCapabilities), ApprovedOrigins: []string{m.TargetOrigin}}}
	x.mu.Lock()
	x.tab = t
	x.mu.Unlock()
	x.tabs.mu.Lock()
	x.tabs.byID[t.id] = t
	x.tabs.mu.Unlock()
}

func (x *extension) SessionReady(_ string, generation uint64, origin string) {
	if s := x.stream(generation); s != nil {
		x.shared().isAt(origin)
		s.ready <- origin // it comes once
	}
}

func (x *extension) Response(generation uint64, r *wire.BrowserResponse) {
	if s := x.stream(generation); s != nil {
		if origin := cmp.Or(r.GetActionOk().GetTargetOrigin(), r.GetSnapshot().GetTargetOrigin()); origin != "" {
			x.shared().isAt(origin)
		}
		s.answer(r)
	}
}

func (t *sharedTab) isAt(origin string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.at = origin
}

func (x *extension) Blocked(b nativemessaging.Blocked) {
	if t := x.shared(); t != nil {
		t.mu.Lock()
		// It can cross with the user's approval of every website. Then nobody has to decide.
		settled := t.policy.AllowAnyOrigin
		if !settled {
			t.blocked = &b
		}
		t.mu.Unlock()
		if settled {
			return
		}
		// Never the address: it is for the user only.
		slog.Info("a shared tab waits for the user's decision", "tab", t.id, "kind", b.Kind)
		x.tabs.changed()
	}
}

func (x *extension) BlockGone(_, block string) {
	if t := x.shared(); t != nil {
		t.mu.Lock()
		if t.blocked != nil && t.blocked.BlockID == block {
			t.blocked = nil
		}
		t.mu.Unlock()
		x.tabs.changed()
	}
}

func (x *extension) SessionEnded(_ string, generation uint64, reason nativemessaging.EndReason) {
	if t := x.shared(); t != nil {
		t.mu.Lock()
		t.blocked = nil
		t.mu.Unlock()
		x.tabs.changed()
	}
	if s := x.stream(generation); s != nil {
		// The extension has told the agent already, unless its connection was lost.
		if reason == nativemessaging.UserStopped {
			s.end(browserbridge.CodeCancelled, "the user has stopped sharing the tab", nativemessaging.ErrNoShare)
		} else {
			s.end(browserbridge.CodeTargetClosed, "the tab is not shared any more", nativemessaging.ErrNoShare)
		}
	}
}

func (x *extension) ShareEnded(_ string, reason nativemessaging.EndReason) {
	x.mu.Lock()
	t := x.tab
	x.tab = nil
	x.mu.Unlock()
	if t != nil {
		x.tabs.over(t, browserbridge.CodeTargetClosed, "the tab is not shared any more")
		slog.Info("a tab is not shared any more", "tab", t.id, "reason", reason)
	}
}

// over is final: nobody can open the tab again. A stream still tells its agent why, and
// the device goes with it.
func (s *sharedTabs) over(t *sharedTab, code browserbridge.ErrorCode, why string) {
	t.mu.Lock()
	t.ended, t.blocked = true, nil
	live := t.live
	t.mu.Unlock()
	s.changed()
	if live == nil {
		s.forget(t)
		return
	}
	live.end(code, why, nativemessaging.ErrNoShare)
}

// The owner's side.

// owned is the share with our ID.
func (s *sharedTabs) owned(id string) (*sharedTab, error) {
	if t := s.get(id); t != nil {
		return t, nil
	}
	return nil, nativemessaging.ErrNoShare
}

// Stop lets go of a tab, and cancels what the agent does there.
func (s *sharedTabs) Stop(id string) error {
	t, err := s.owned(id)
	if err != nil {
		return err
	}
	err = t.bridge.EndShare(t.shareID)
	s.over(t, browserbridge.CodeCancelled, "the user has stopped sharing the tab")
	return err
}

// Blocked is the step to another website that waits for the user, if any. Its URL is for
// the user's eyes only.
func (s *sharedTabs) Blocked(id string) (b nativemessaging.Blocked, waits bool) {
	t := s.get(id)
	if t == nil {
		return b, false
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.blocked == nil {
		return b, false
	}
	return *t.blocked, true
}

// Decide answers Blocked. An approval holds for this website until the share ends.
func (s *sharedTabs) Decide(id, block string, approved bool) error {
	t, err := s.owned(id)
	if err != nil {
		return err
	}
	t.deciding.Lock()
	defer t.deciding.Unlock()
	b, waits := s.Blocked(id)
	if !waits || b.BlockID != block {
		return nativemessaging.ErrNoBlock
	}
	if err := t.bridge.Decide(t.shareID, block, approved); err != nil {
		return err
	}
	defer s.changed()
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.blocked != nil && t.blocked.BlockID == block {
		t.blocked = nil
	}
	if approved { // the extension has added it to this session itself, and goes there
		t.policy.ApprovedOrigins = with(t.policy.ApprovedOrigins, b.Origin)
		t.at = b.Origin
	}
	return nil
}

// ApproveOrigin lets the tab go to one more website.
func (s *sharedTabs) ApproveOrigin(id, address string) error {
	origin, err := browserbridge.OriginOf(address)
	if err != nil {
		return err
	}
	return s.change(id, func(_ *sharedTab, p *nativemessaging.Policy) { p.ApprovedOrigins = with(p.ApprovedOrigins, origin) })
}

// ApproveAnyOrigin lets the tab go to every http and https website without asking, until
// the share ends, and a popup opens in the same tab. What waits for the user goes on at
// once. A file still goes only to the websites that it was approved for.
func (s *sharedTabs) ApproveAnyOrigin(id string) error {
	return s.change(id, func(t *sharedTab, p *nativemessaging.Policy) {
		p.AllowAnyOrigin = true
		if t.blocked != nil {
			t.at, t.blocked = t.blocked.Origin, nil
		}
	})
}

// Allow replaces what kinds of action an agent may do.
func (s *sharedTabs) Allow(id string, c ...wire.BrowserCapability) error {
	for i, one := range c {
		if !slices.Contains(tabCapabilities, one) || slices.Contains(c[:i], one) {
			return errors.New("not a list of browser capabilities")
		}
	}
	return s.change(id, func(_ *sharedTab, p *nativemessaging.Policy) { p.Capabilities = slices.Clone(c) })
}

// ApproveFile lets an agent upload one file of this computer to these websites, under
// the ID that it returns, until the share ends. The agent never gets the path.
func (s *sharedTabs) ApproveFile(id, path string, addresses ...string) (fileID string, err error) {
	f, err := newTabFile(path, addresses)
	if err != nil {
		return "", err
	}
	fileID = "bfile_" + rand.Text()
	err = s.change(id, func(t *sharedTab, p *nativemessaging.Policy) {
		t.files[fileID] = f
		p.Files = append(slices.Clone(p.Files), nativemessaging.ApprovedFile{FileID: fileID, Origins: f.origins})
	})
	if err != nil {
		return "", err
	}
	return fileID, nil
}

// change is for f with the lock of the tab. The running session gets the new policy too.
func (s *sharedTabs) change(id string, f func(*sharedTab, *nativemessaging.Policy)) error {
	t, err := s.owned(id)
	if err != nil {
		return err
	}
	t.deciding.Lock()
	defer t.deciding.Unlock()
	t.mu.Lock()
	f(t, &t.policy)
	p := t.policy
	t.mu.Unlock()
	defer s.changed()
	if err := t.bridge.SetPolicy(t.shareID, p); !errors.Is(err, nativemessaging.ErrNoSession) {
		return err
	}
	return nil
}

func with(list []string, s string) []string {
	if slices.Contains(list, s) {
		return list
	}
	return append(slices.Clone(list), s)
}

// tabFile is a file as the user approved it.
type tabFile struct {
	path    string
	info    fs.FileInfo
	origins []string
}

func newTabFile(path string, addresses []string) (f tabFile, err error) {
	for _, a := range addresses {
		o, err := browserbridge.OriginOf(a)
		if err != nil {
			return f, err
		}
		f.origins = with(f.origins, o)
	}
	if len(f.origins) == 0 {
		return f, errors.New("a file needs a website that it may go to")
	}
	if path, err = filepath.Abs(path); err != nil {
		return f, err
	}
	// What the user sees now is what is uploaded, not what a link leads to later.
	if f.path, err = filepath.EvalSymlinks(path); err != nil {
		return f, err
	}
	if f.info, err = os.Lstat(f.path); err != nil {
		return f, err
	}
	switch {
	case !f.info.Mode().IsRegular():
		return f, fmt.Errorf("%s is not a file", f.path)
	case f.info.Size() > nativemessaging.MaxFile:
		return f, fmt.Errorf("%s is larger than %d MiB", f.path, nativemessaging.MaxFile>>20)
	}
	return f, nil
}

// same: it is still the file that the user approved.
func (f tabFile) same(now fs.FileInfo) bool {
	return os.SameFile(now, f.info) && now.Mode().IsRegular() && now.Size() == f.info.Size() && now.ModTime().Equal(f.info.ModTime())
}

func (x *extension) Open(_ context.Context, fileID, origin string) (*nativemessaging.File, error) {
	t := x.shared()
	if t == nil {
		return nil, nativemessaging.ErrFileNotApproved
	}
	t.mu.Lock()
	f, ok := t.files[fileID]
	t.mu.Unlock()
	switch {
	case !ok:
		return nil, nativemessaging.ErrFileNotApproved
	case !slices.Contains(f.origins, origin):
		return nil, nativemessaging.ErrFileOriginMismatch
	}
	// Before it is opened, which could wait for ever for something else; and after, as it
	// may have been replaced in between.
	if now, err := os.Lstat(f.path); err != nil || !f.same(now) {
		return nil, nativemessaging.ErrFileNotApproved
	}
	content, err := os.Open(f.path)
	if err != nil {
		return nil, nativemessaging.ErrFileNotApproved
	}
	if now, err := content.Stat(); err != nil || !f.same(now) {
		content.Close()
		return nil, nativemessaging.ErrFileNotApproved
	}
	kind, _, _ := strings.Cut(mime.TypeByExtension(filepath.Ext(f.path)), ";")
	return &nativemessaging.File{Name: filepath.Base(f.path), MIMEType: kind, Size: f.info.Size(), Content: content}, nil
}

// An agent's stream.

const (
	// readyTime is how long the extension may take to begin a session.
	readyTime = 10 * time.Second
	// flushTime is how long the last answers may take.
	flushTime = 5 * time.Second
	// maxUnsent is how many bytes of answers can wait for an agent that doesn't read.
	// The extension doesn't wait for it, and a screenshot has up to 32 MiB.
	maxUnsent = 64 << 20
	// answerCost counts for each answer besides its content.
	answerCost = 1 << 10
	// maxRequests is how many requests the extension takes in one session.
	maxRequests = 100_000
)

// tabStream is one stream, which is one session of the extension: big-endian frames of
// binary Protobuf for the agent, messages of the bridge for the extension.
type tabStream struct {
	generation uint64
	agent      string // its name for the user, or ""
	ready      chan string
	// changed has room for one signal: out or closing is different.
	changed chan struct{}

	mu     sync.Mutex
	out    []browserv1.Message
	unsent int
	// open are the requests without their last answer, and asked counts all.
	open  map[string]bool
	asked int
	// full: the extension takes no more actions in this session.
	full bool
	// closing: out is still sent, and no more. why is for the device bridge.
	closing bool
	why     error
}

// stream serves one stream of an agent until it, the lease or the share ends, and closes
// conn. The tab stays shared.
func (s *sharedTabs) stream(ctx context.Context, t *sharedTab, conn io.ReadWriteCloser) error {
	defer conn.Close()
	generation, err := s.generations.next()
	if err != nil {
		return fmt.Errorf("count the browser sessions: %w", err)
	}
	st := &tabStream{generation: generation, ready: make(chan string, 1), changed: make(chan struct{}, 1), open: map[string]bool{}}
	agent := s.lessee(devicebridge.BrowserLocalID(t.id))
	if !utf8.ValidString(agent) || len(agent) > 200 {
		agent = ""
	}
	st.agent = agent

	t.deciding.Lock()
	t.mu.Lock()
	ended, policy := t.ended, t.policy
	if !ended {
		t.live = st
	}
	t.mu.Unlock()
	if ended {
		t.deciding.Unlock()
		return nativemessaging.ErrNoShare
	}
	err = t.bridge.StartSession(t.shareID, generation, agent, policy)
	t.deciding.Unlock()
	defer func() {
		// Cancels what still runs. It is no error when the session is over already.
		_ = t.bridge.EndSession(t.shareID, generation)
		t.mu.Lock()
		t.live, t.blocked = nil, nil
		ended := t.ended
		t.mu.Unlock()
		s.changed()
		if ended {
			s.forget(t)
		}
	}()
	if err != nil {
		return err
	}
	return st.serve(ctx, t, conn, policy.Capabilities)
}

func (st *tabStream) serve(ctx context.Context, t *sharedTab, conn io.ReadWriteCloser, allowed nativemessaging.Capabilities) error {
	late := time.NewTimer(readyTime)
	defer late.Stop()
	var origin string
	for waiting := true; waiting; {
		select {
		case origin = <-st.ready:
			waiting = false
		case <-st.changed:
			if _, closing, why := st.take(); closing {
				return why // before the hello there is nothing to tell
			}
		case <-late.C:
			return errors.New("the browser extension did not answer")
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	hello := &browserbridge.Hello{ProtocolVersion: browserbridge.ProtocolVersion, SessionGeneration: st.generation,
		Capabilities:  &browserv1.BrowserCapabilities{Capabilities: allowed},
		MaxFrameBytes: browserbridge.MaxResponseBytes, MaxScreenshotChunkBytes: browserbridge.MaxScreenshotChunkBytes, TargetOrigin: origin}
	defer context.AfterFunc(ctx, func() { conn.Close() })()
	if err := browserbridge.WriteMessage(conn, browserbridge.MaxHelloBytes, hello); err != nil {
		return err
	}
	read := make(chan struct{})
	go func() {
		defer close(read)
		st.read(t, conn)
	}()
	defer func() {
		conn.Close()
		<-read
	}()
	var flushing *time.Timer
	for {
		out, closing, why := st.take()
		if closing && flushing == nil {
			flushing = time.AfterFunc(flushTime, func() { conn.Close() })
			defer flushing.Stop()
		}
		for _, m := range out {
			if err := browserbridge.WriteMessage(conn, browserbridge.MaxResponseBytes, m); err != nil {
				if closing {
					return why
				}
				return err
			}
			st.sent(m)
		}
		if closing {
			return why
		}
		if len(out) == 0 {
			select {
			case <-st.changed:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
	}
}

func (st *tabStream) take() (out []browserv1.Message, closing bool, why error) {
	st.mu.Lock()
	defer st.mu.Unlock()
	out, st.out = st.out, nil
	return out, st.closing, st.why
}

func (st *tabStream) signal() {
	select {
	case st.changed <- struct{}{}:
	default:
	}
}

func cost(m browserv1.Message) int { return browserv1.Size(m) + answerCost }

func (st *tabStream) sent(m browserv1.Message) {
	st.mu.Lock()
	defer st.mu.Unlock()
	st.unsent -= cost(m)
}

// put never waits, as the extension's events come here. The caller has the lock.
func (st *tabStream) put(r *browserbridge.Response) {
	if st.unsent += cost(r); st.unsent > maxUnsent {
		st.out, st.closing, st.why = nil, true, errors.New("the agent does not read its answers")
	} else {
		st.out = append(st.out, r)
	}
	st.signal()
}

// answer is from the extension.
func (st *tabStream) answer(r *wire.BrowserResponse) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.closing {
		return
	}
	st.put(r)
	id, code := r.GetRequestId(), r.GetError().GetCode()
	if st.closing {
		return
	}
	if id == "" { // the end of the session
		st.closing, st.why = true, &browserbridge.Error{Code: code, Message: r.GetError().GetMessage()}
		if code == browserbridge.CodeCancelled || code == browserbridge.CodeTargetClosed { // that of the share too
			st.why = nativemessaging.ErrNoShare
		}
		return
	}
	if k := r.GetScreenshot(); k != nil && uint64(k.GetOffset())+uint64(len(k.GetData())) < uint64(k.GetTotalBytes()) {
		return // more of it comes
	}
	delete(st.open, id)
	st.full = st.full || code == browserbridge.CodeQueueFull && st.asked >= maxRequests
	// As with an isolated browser: the agent connects again, under the same lease.
	if st.full && len(st.open) == 0 {
		st.closing = true
	}
}

// end tells the agent why the session is over, unless it was told already.
func (st *tabStream) end(code browserbridge.ErrorCode, message string, why error) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.closing {
		return
	}
	st.put(st.refusal("", code, message, false))
	if !st.closing {
		st.closing, st.why = true, why
	}
}

func (st *tabStream) refusal(id string, code browserbridge.ErrorCode, message string, notExecuted bool) *browserbridge.Response {
	return &browserbridge.Response{RequestId: id, SessionGeneration: st.generation, Result: &browserv1.BrowserBridgeResponse_Error{
		Error: &browserv1.BrowserBridgeError{Code: code, Message: message, NotExecuted: notExecuted}}}
}

// read passes on the agent's requests, until conn closes or the agent breaks the
// protocol. The extension checks and answers them.
func (st *tabStream) read(t *sharedTab, conn io.Reader) {
	broken := func(code browserbridge.ErrorCode, err error) {
		st.end(code, err.Error(), &browserbridge.Error{Code: code, Message: err.Error()})
	}
	for {
		b, err := browserbridge.ReadFrame(conn, browserbridge.MaxRequestBytes)
		switch {
		case errors.Is(err, browserbridge.ErrFrameTooLarge):
			broken(browserbridge.CodeFrameTooLarge, err)
			return
		case errors.Is(err, browserbridge.ErrEmptyFrame):
			broken(browserbridge.CodeInvalidRequest, err)
			return
		case err != nil: // the agent's end of the stream is gone
			st.mu.Lock()
			st.closing = true
			st.mu.Unlock()
			st.signal()
			return
		}
		r := &browserbridge.Request{}
		if browserv1.Unmarshal(b, r) != nil {
			broken(browserbridge.CodeInvalidRequest, browserbridge.ErrMalformed)
			return
		}
		id := r.GetRequestId()
		st.mu.Lock()
		st.open[id] = true // before the answer can come
		st.asked++
		st.mu.Unlock()
		switch err := t.bridge.Request(st.generation, r); {
		case err == nil:
		case errors.Is(err, nativemessaging.ErrInvalidRequest) && id != "" && len(id) <= browserbridge.MaxRequestID:
			st.answer(st.refusal(id, browserbridge.CodeInvalidRequest, "the request has something that the browser extension doesn't know, or is too long", true))
		case errors.Is(err, nativemessaging.ErrInvalidRequest):
			broken(browserbridge.CodeInvalidRequest, browserbridge.ErrMalformed)
			return
		default:
			return // the session is over, and its end is on the way
		}
	}
}

// generations counts the sessions of all shared tabs. Each number is greater than all
// before it, also after a restart.
type generations struct {
	path string

	mu   sync.Mutex
	last uint64
}

func (g *generations) next() (uint64, error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.last == 0 {
		b, err := os.ReadFile(g.path)
		if err != nil && !errors.Is(err, fs.ErrNotExist) {
			return 0, err
		}
		g.last, _ = strconv.ParseUint(strings.TrimSpace(string(b)), 10, 64)
	}
	// The clock is for a file that was lost, and the file for a clock that was set back.
	n := max(g.last+1, uint64(time.Now().UnixMilli()))
	if err := os.MkdirAll(filepath.Dir(g.path), 0o700); err != nil {
		return 0, err
	}
	// Saved before it is used.
	if err := os.WriteFile(g.path+".tmp", []byte(strconv.FormatUint(n, 10)+"\n"), 0o600); err != nil {
		return 0, err
	}
	if err := os.Rename(g.path+".tmp", g.path); err != nil {
		return 0, err
	}
	g.last = n
	return n, nil
}
