// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

const (
	// settleTime is how long an action waits for what it set off: a page that
	// loads, or a popup.
	settleTime = 150 * time.Millisecond
	// loadTime limits the wait for a page that an action set off.
	loadTime = 10 * time.Second
	// popupTime is how long an unwanted popup may exist without asking for a page.
	popupTime = time.Second
	// announceTime is how long after Page.windowOpen its popup appears at most.
	announceTime = 2 * time.Second

	isolatedWorld = "workfort-browserbridge"
)

// BlockedKind is what waits for the owner.
type BlockedKind string

const (
	BlockedNavigation BlockedKind = "navigation"
	BlockedPopup      BlockedKind = "popup"
)

// Blocked is a step to a website that the owner has not approved. The tab stays
// where it is until the owner decides. URL is for the owner only: the agent gets
// the origin.
type Blocked struct {
	ID     string
	Kind   BlockedKind
	Origin string
	URL    string

	// request is the held request of a form. A link's or a redirect's has failed
	// already, and is made anew.
	request string
}

func (b *Blocked) err() *Error {
	if b.Kind == BlockedPopup {
		return fail(CodePopupBlocked, "the page tried to open a popup; the owner has to approve it")
	}
	return fail(CodeOriginApprovalRequired, "the page tried to go to a website that the owner has not approved")
}

// tabPolicy is what the tab asks the grant.
type tabPolicy struct {
	origin func(origin string) bool
	popup  func(origin string) bool
	file   func(id, origin string) (path string, err error)
	// downloads is the absolute path of the directory for downloads. When it is
	// empty, there are none.
	downloads string
	// blocked tells the owner; it must not block.
	blocked func(Blocked)
	// unblocked tells that nothing waits for the owner any more, or that something else
	// is about to. It must not block. Optional.
	unblocked func()
}

// tab is one page of an isolated browser, for its whole life: it never moves to
// another one.
type tab struct {
	cdp    *cdp
	policy tabPolicy
	closed chan struct{}
	once   sync.Once

	// Set before the gates are on, and constant after that.
	target, session string

	mu      sync.Mutex
	changed chan struct{} // closed on every change of the fields below
	ready   bool
	// held is what waits for the owner. blocks counts what was blocked, with the
	// last one in blockErr; some of it no owner can approve.
	held     *Blocked
	blocks   int
	blockErr *Error
	// loading: the page is on its way to another one.
	loading bool
	// parsed is the loader of the last page whose DOM was complete.
	parsed string
	// popups counts what wanted a window, and announced is when Chrome last said so.
	popups    int
	announced time.Time
	// discarding are the sessions of popups on their way out; the channel gets the
	// requests that they made.
	discarding map[string]chan string
	// frames counts the changes to the frames of the page.
	frames int

	// Only one action runs at a time, and only actions use these. An element keeps
	// its ref as long as its document is there, over all streams; no ref is ever
	// used for another element.
	refs    map[string]node
	refOf   map[node]string
	lastRef int
}

// openTab makes the one tab of the browser, with every gate closed before it
// goes anywhere.
func openTab(ctx context.Context, tr transport, policy tabPolicy) (*tab, error) {
	t := &tab{policy: policy, closed: make(chan struct{}), changed: make(chan struct{}), discarding: map[string]chan string{},
		refs: map[string]node{}, refOf: map[node]string{}}
	t.cdp = newCDP(tr, t.event)
	go func() {
		<-t.cdp.closed
		t.end()
	}()
	if err := t.open(ctx); err != nil {
		t.cdp.close()
		return nil, err
	}
	return t, nil
}

type object = map[string]any

func (t *tab) open(ctx context.Context) error {
	var target struct{ TargetID string }
	if err := t.cdp.invoke(ctx, "", "Target.createTarget", object{"url": "about:blank"}, &target); err != nil {
		return err
	}
	var attached struct{ SessionID string }
	if err := t.cdp.invoke(ctx, "", "Target.attachToTarget", object{"targetId": target.TargetID, "flatten": true}, &attached); err != nil {
		return err
	}
	t.mu.Lock()
	t.target, t.session, t.ready = target.TargetID, attached.SessionID, true
	t.mu.Unlock()
	downloads := object{"behavior": "deny"}
	if t.policy.downloads != "" {
		downloads = object{"behavior": "allow", "downloadPath": t.policy.downloads}
	}
	for _, c := range []struct {
		session, method string
		params          object
	}{
		{"", "Browser.setDownloadBehavior", downloads},
		// New pages wait until event has looked at them.
		{"", "Target.setAutoAttach", object{"autoAttach": true, "waitForDebuggerOnStart": true, "flatten": true}},
		{t.session, "Page.enable", nil},
		{t.session, "Page.setLifecycleEventsEnabled", object{"enabled": true}},
		{t.session, "Page.setPrerenderingAllowed", object{"isAllowed": false}},
		// No native file dialog when a file field is clicked.
		{t.session, "Page.setInterceptFileChooserDialog", object{"enabled": true}},
		// Every document waits, after each redirect too, before a byte is sent.
		{t.session, "Fetch.enable", object{"patterns": []object{{"urlPattern": "*", "resourceType": "Document", "requestStage": "Request"}}}},
	} {
		if err := t.cdp.invoke(ctx, c.session, c.method, c.params, nil); err != nil {
			return err
		}
	}
	return nil
}

// end is final: the tab, or its browser, is gone.
func (t *tab) end() { t.once.Do(func() { close(t.closed) }) }

// notify wakes everyone in until. The caller has the lock.
func (t *tab) notify() {
	close(t.changed)
	t.changed = make(chan struct{})
}

// until waits for cond, which is called with the lock.
func (t *tab) until(ctx context.Context, cond func() bool) error {
	for {
		t.mu.Lock()
		ok, changed := cond(), t.changed
		t.mu.Unlock()
		if ok {
			return nil
		}
		select {
		case <-changed:
		case <-t.closed:
			return errTabClosed()
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// finishUnless waits for an answer, or for cond, which is called with the lock;
// then result is empty and there is no error.
func (t *tab) finishUnless(ctx context.Context, answer <-chan cdpMessage, result any, cond func() bool) error {
	waiting, cancel := context.WithCancel(ctx)
	defer cancel()
	met := make(chan struct{})
	go func() {
		if t.until(waiting, cond) == nil {
			close(met)
		}
	}()
	select {
	case m := <-answer:
		again := make(chan cdpMessage, 1)
		again <- m
		return t.cdp.finish(context.WithoutCancel(ctx), again, result)
	case <-met:
		return nil
	case <-t.closed:
		return errTabClosed()
	case <-ctx.Done():
		return ctx.Err()
	}
}

func errTabClosed() *Error {
	return fail(CodeTargetClosed, "the tab was closed; the owner has to start a new browser session")
}

func (t *tab) event(session, method string, params json.RawMessage) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.ready {
		return
	}
	switch {
	case method == "Target.attachedToTarget":
		var e struct {
			SessionID  string
			TargetInfo struct{ TargetID, Type, OpenerID, URL string }
		}
		if json.Unmarshal(params, &e) != nil || e.TargetInfo.TargetID == t.target {
			return
		}
		if e.TargetInfo.Type == "page" && e.TargetInfo.OpenerID == t.target {
			requests := make(chan string, 100)
			t.discarding[e.SessionID] = requests
			go t.discard(e.SessionID, e.TargetInfo.TargetID, requests)
			// A frame of another website opens popups without Page.windowOpen.
			if time.Since(t.announced) > announceTime {
				t.popup(e.TargetInfo.URL)
			}
			return
		}
		// The owner's own tabs, and workers: not ours to touch.
		t.cdp.post(e.SessionID, "Runtime.runIfWaitingForDebugger", nil)
		t.cdp.post("", "Target.detachFromTarget", object{"sessionId": e.SessionID})
	case method == "Target.detachedFromTarget":
		var e struct{ SessionID string }
		if json.Unmarshal(params, &e) == nil && e.SessionID == t.session {
			t.end()
		}
	case t.discarding[session] != nil && method == "Fetch.requestPaused":
		var e struct{ RequestID string }
		if json.Unmarshal(params, &e) == nil {
			select {
			case t.discarding[session] <- e.RequestID:
			default: // still held
			}
		}
	case session != t.session:
	case method == "Inspector.targetCrashed":
		t.end()
	case method == "Page.windowOpen":
		var e struct{ URL string }
		if json.Unmarshal(params, &e) == nil {
			t.announced = time.Now()
			t.popup(e.URL)
		}
	case method == "Page.javascriptDialogOpening":
		// "No" to every question, as an order may depend on it; but a page may be left.
		var e struct{ Type string }
		_ = json.Unmarshal(params, &e)
		t.cdp.post(t.session, "Page.handleJavaScriptDialog", object{"accept": e.Type == "beforeunload"})
	case method == "Fetch.requestPaused":
		var e struct {
			RequestID string
			FrameID   string
			Request   struct{ URL, Method string }
		}
		if json.Unmarshal(params, &e) == nil {
			t.document(e.RequestID, e.FrameID, e.Request.URL, e.Request.Method)
		}
	case method == "Page.frameAttached", method == "Page.frameNavigated", method == "Page.frameDetached":
		t.frames++
	case method == "Page.lifecycleEvent":
		var e struct{ FrameID, LoaderID, Name string }
		if json.Unmarshal(params, &e) == nil && e.FrameID == t.target && e.Name == "DOMContentLoaded" {
			t.parsed, t.loading = e.LoaderID, false
			t.notify()
		}
	case method == "Page.frameStoppedLoading":
		var e struct{ FrameID string }
		if json.Unmarshal(params, &e) == nil && e.FrameID == t.target {
			t.loading = false
			t.notify()
		}
	}
}

// discard closes a popup before it has sent anything. The page that opened it
// waits inside window.open until the popup runs, and for ever if it is closed
// before that; so it runs, and goes once its request has failed. Holding the request is
// not enough: Chrome lets go what is held when the popup closes.
func (t *tab) discard(session, target string, requests <-chan string) {
	ctx, cancel := context.WithTimeout(context.Background(), popupTime)
	defer cancel()
	everything := object{"patterns": []object{{"urlPattern": "*"}}}
	if t.cdp.invoke(ctx, session, "Fetch.enable", everything, nil) == nil &&
		t.cdp.invoke(ctx, session, "Runtime.runIfWaitingForDebugger", nil, nil) == nil {
		select {
		case request := <-requests:
			_ = t.cdp.invoke(ctx, session, "Fetch.failRequest", object{"requestId": request, "errorReason": "Aborted"}, nil)
		case <-ctx.Done(): // it wants nothing, as about:blank
		case <-t.closed:
		}
	}
	t.cdp.post("", "Target.closeTarget", object{"targetId": target})
	t.mu.Lock()
	defer t.mu.Unlock()
	delete(t.discarding, session)
}

// document decides about a page before its request leaves. The main frame's ID is
// that of the target. Frames inside the page may be of any website, as payment
// forms are; actions reach only into those of approved websites.
func (t *tab) document(request, frame, url, method string) {
	if frame != t.target {
		t.cdp.post(t.session, "Fetch.continueRequest", object{"requestId": request})
		return
	}
	origin := originOrNone(url)
	if t.policy.origin(origin) {
		t.release()
		t.loading = true
		t.notify()
		t.cdp.post(t.session, "Fetch.continueRequest", object{"requestId": request})
		return
	}
	b := Blocked{Kind: BlockedNavigation, Origin: origin, URL: url, request: request}
	if method == http.MethodGet {
		// Chrome lets go what is held when the tab closes, so hold only what can't be
		// made again.
		t.abort(b)
		b.request = ""
	}
	t.block(b)
}

// popup is about a page that wants a window of its own. An approved one opens in
// this tab: actions never move to another.
func (t *tab) popup(url string) {
	t.popups++
	origin := originOrNone(url)
	if t.policy.origin(origin) && t.policy.popup(origin) {
		t.loading = true
		t.notify()
		t.cdp.post(t.session, "Page.navigate", object{"url": url})
		return
	}
	t.block(Blocked{Kind: BlockedPopup, Origin: origin, URL: url})
}

// block holds b for the owner, in place of what was held before. Without a web
// origin there is nothing to approve, so it is just refused.
func (t *tab) block(b Blocked) {
	t.release()
	b.ID = newID("bblk_")
	t.blocks++
	t.blockErr = b.err()
	t.loading = false
	if b.Origin != "" {
		t.held = &b
		t.policy.blocked(b)
	} else {
		t.blockErr.Message += ", which is not possible for this address"
		t.abort(b)
	}
	t.notify()
}

// release gives up what is held.
func (t *tab) release() {
	if t.held != nil {
		t.abort(*t.held)
		t.held = nil
		t.settled()
	}
}

// settled: what was held isn't any more.
func (t *tab) settled() {
	if t.policy.unblocked != nil {
		t.policy.unblocked()
	}
}

// abort leaves the page as it is, without an error page.
func (t *tab) abort(b Blocked) {
	if b.request != "" {
		t.cdp.post(t.session, "Fetch.failRequest", object{"requestId": b.request, "errorReason": "Aborted"})
	}
}

// shut closes the connection to the browser, after a held form has failed.
func (t *tab) shut() {
	t.mu.Lock()
	b := t.held
	t.held = nil
	t.mu.Unlock()
	if b != nil {
		t.settled()
	}
	if b != nil && b.request != "" {
		ctx, cancel := context.WithTimeout(context.Background(), popupTime)
		defer cancel()
		_ = t.cdp.invoke(ctx, t.session, "Fetch.failRequest", object{"requestId": b.request, "errorReason": "Aborted"}, nil)
	}
	t.cdp.close()
}

func (t *tab) heldNow() (Blocked, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.held == nil {
		return Blocked{}, false
	}
	return *t.held, true
}

var ErrNotHeld = errors.New("this is not waiting for a decision any more")

// decide goes on with what is held, or gives it up. The action that led to it is
// not done again.
func (t *tab) decide(id string, approved bool) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.held == nil || t.held.ID != id {
		return ErrNotHeld
	}
	b := *t.held
	t.held = nil
	t.settled()
	defer t.notify()
	switch {
	case !approved:
		t.abort(b)
	case b.request != "":
		t.loading = true
		t.cdp.post(t.session, "Fetch.continueRequest", object{"requestId": b.request})
	default:
		t.loading = true
		t.cdp.post(t.session, "Page.navigate", object{"url": b.URL})
	}
	return nil
}

// origin is where the tab is, or "" when it is on no website.
func (t *tab) origin(ctx context.Context) string {
	p, err := t.page(ctx)
	if err != nil {
		return ""
	}
	return p.origin
}

// perform runs one action. When ctx ends it returns at once with ctx's error; the
// browser may still do what it was told already. An action whose effect is
// complete succeeds, whatever ctx says.
func (t *tab) perform(ctx context.Context, r *Request) (*result, error) {
	res := &result{}
	run, err := t.admit(ctx, r)
	if err == nil {
		err = run(res)
	}
	if err != nil {
		select {
		case <-t.closed:
			return nil, errTabClosed()
		default:
			return nil, err
		}
	}
	return res, nil
}

func (t *tab) approved(origin string) bool { return origin != "" && t.policy.origin(origin) }

// blocking is the held step of the page, if there is one. A popup doesn't hold up
// the page that wanted it.
func (t *tab) blocking() error {
	if held, ok := t.heldNow(); ok && held.Kind == BlockedNavigation {
		e := held.err()
		e.NotExecuted = true
		return e
	}
	return nil
}

func (t *tab) blocksNow() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.blocks
}

// admit decides whether an action may touch the page, right before it does. run
// does it. Until then nothing has happened to the page.
func (t *tab) admit(ctx context.Context, r *Request) (run func(*result) error, err error) {
	if a := r.GetNavigate(); a != nil {
		origin, err := OriginOf(a.GetUrl())
		if err != nil {
			return nil, refuse(CodeInvalidRequest, "%s", err)
		}
		if !t.approved(origin) {
			return nil, refuse(CodeOriginApprovalRequired, "the owner has not approved this website")
		}
		return func(*result) error { return t.navigate(ctx, a.GetUrl()) }, nil
	}
	if err := t.blocking(); err != nil {
		return nil, err
	}
	before := t.blocksNow()
	loading, cancel := context.WithTimeout(ctx, loadTime)
	defer cancel()
	_ = t.until(loading, func() bool { return !t.loading || t.blocks != before })
	if err := t.blockedSince(before); err != nil {
		var e *Error
		if errors.As(err, &e) {
			e.NotExecuted = true
		}
		return nil, err
	}
	now, err := t.page(ctx)
	if err != nil {
		return nil, err
	}
	if !t.approved(now.origin) {
		return nil, refuse(CodeOriginApprovalRequired, "the tab is not on a website that the owner has approved")
	}
	var el *element
	if ref := elementOf(r); ref != "" {
		if el, err = t.element(ctx, ref); err != nil {
			return nil, err
		}
	}
	act := func(do func() error) func(*result) error {
		return func(*result) error {
			if err := do(); err != nil {
				return err
			}
			return t.settle(ctx, before)
		}
	}
	switch a := r.GetAction().(type) {
	case *browserv1.BrowserBridgeRequest_Snapshot:
		return func(res *result) (err error) { res.snapshot, err = t.snapshot(ctx); return err }, nil
	case *browserv1.BrowserBridgeRequest_Screenshot:
		return func(res *result) (err error) { res.picture, err = t.screenshot(ctx, a.Screenshot); return err }, nil
	case *browserv1.BrowserBridgeRequest_Wait:
		return func(*result) error { return t.wait(ctx, a.Wait) }, nil
	case *browserv1.BrowserBridgeRequest_Click:
		return act(func() error { return t.click(ctx, el) }), nil
	case *browserv1.BrowserBridgeRequest_Type:
		return act(func() error { return t.typeText(ctx, el, a.Type) }), nil
	case *browserv1.BrowserBridgeRequest_Select:
		return act(func() error { return t.choose(ctx, el, a.Select.GetValues()) }), nil
	case *browserv1.BrowserBridgeRequest_Scroll:
		return act(func() error { return t.scroll(ctx, el, a.Scroll) }), nil
	case *browserv1.BrowserBridgeRequest_UploadApprovedFile:
		// All of them before the first one is attached.
		var paths []string
		for _, id := range filesOf(a.UploadApprovedFile) {
			path, err := t.policy.file(id, el.origin)
			if err != nil {
				return nil, err
			}
			paths = append(paths, path)
		}
		return act(func() error { return t.upload(ctx, el, paths) }), nil
	}
	return nil, refuse(CodeInvalidRequest, "unknown action")
}

// settle waits for what a finished action set off. The action is done, so ctx
// only shortens the wait.
func (t *tab) settle(ctx context.Context, before int) error {
	short, cancel := context.WithTimeout(context.WithoutCancel(ctx), settleTime)
	defer cancel()
	_ = t.until(short, func() bool { return t.blocks != before })
	long, cancel := context.WithTimeout(ctx, loadTime)
	defer cancel()
	_ = t.until(long, func() bool { return !t.loading || t.blocks != before })
	return t.blockedSince(before)
}

func (t *tab) blockedSince(before int) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.blocks == before {
		return nil
	}
	e := *t.blockErr
	return &e
}

// navigate has no check of its own: document checks every address, and also those
// of redirects.
func (t *tab) navigate(ctx context.Context, url string) error {
	before := t.blocksNow()
	answer, err := t.cdp.start(t.session, "Page.navigate", object{"url": url})
	if err != nil {
		return err
	}
	// The answer comes only when the page does, so not while a redirect is held.
	var nav struct {
		LoaderID, ErrorText string
		IsDownload          bool
	}
	err = t.finishUnless(ctx, answer, &nav, func() bool { return t.blocks != before })
	if err == nil {
		if err := t.blockedSince(before); err != nil {
			return err
		}
		if nav.IsDownload && t.policy.downloads != "" { // no page comes; the tab stays
			return t.settle(ctx, before)
		}
		if nav.ErrorText != "" {
			return fail(CodeInvalidRequest, "the page did not load")
		}
	}
	if err == nil && nav.LoaderID != "" { // empty: the same page, at another #place
		err = t.until(ctx, func() bool { return t.parsed == nav.LoaderID || t.blocks != before })
	}
	if ctx.Err() != nil {
		t.cdp.post(t.session, "Page.stopLoading", nil)
	}
	if err != nil {
		return err
	}
	return t.settle(ctx, before)
}

// wait lasts until ctx ends, if what it waits for doesn't come.
func (t *tab) wait(ctx context.Context, w *browserv1.BrowserWaitAction) error {
	var end <-chan time.Time
	if d := w.GetDurationMs(); d != 0 {
		timer := time.NewTimer(time.Duration(d) * time.Millisecond)
		defer timer.Stop()
		end = timer.C
	}
	poll := time.NewTicker(100 * time.Millisecond)
	defer poll.Stop()
	for {
		// A page that is just changing has no text yet.
		if end == nil && t.shows(ctx, w.GetVisibleText()) {
			return nil
		}
		select {
		case <-end:
			return nil
		case <-poll.C:
		case <-t.closed:
			return errTabClosed()
		case <-ctx.Done():
			return ctx.Err()
		}
		if err := t.blocking(); err != nil {
			return err
		}
	}
}
