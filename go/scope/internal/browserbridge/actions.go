// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
)

const (
	maxNodes    = 5000
	maxNodeText = 500
	// maxSnapshotBytes leaves room in a frame for the rest of the result.
	maxSnapshotBytes = MaxFrameBytes - 64<<10
)

// world is where this package's own functions run: the page can't change what
// they use, or see them.
func (t *tab) world(ctx context.Context) (int64, error) {
	var w struct{ ExecutionContextID int64 }
	err := t.cdp.invoke(ctx, t.session, "Page.createIsolatedWorld", object{"frameId": t.target, "worldName": isolatedWorld}, &w)
	return w.ExecutionContextID, err
}

type evaluated struct {
	Result           struct{ Value json.RawMessage }
	ExceptionDetails *struct{ Text string }
}

func (e evaluated) into(result any) error {
	if e.ExceptionDetails != nil {
		return fail(CodeNotActionable, "the page did not allow it")
	}
	if result == nil {
		return nil
	}
	return json.Unmarshal(e.Result.Value, result)
}

func (t *tab) text(ctx context.Context) (string, error) {
	world, err := t.world(ctx)
	if err != nil {
		return "", err
	}
	var e evaluated
	if err := t.cdp.invoke(ctx, t.session, "Runtime.evaluate", object{"contextId": world, "returnByValue": true,
		"expression": `document.body ? document.body.innerText : ""`}, &e); err != nil {
		return "", err
	}
	var text string
	return text, e.into(&text)
}

// element is an element of the last snapshot, still on the same page.
type element struct {
	node   int64  // backendNodeId
	object string // in the isolated world
}

func (t *tab) element(ctx context.Context, now page, ref string) (element, error) {
	stale := fail(CodeStaleRef, "this ref is not from the last snapshot of this page; take a new one")
	node, ok := t.refs[ref]
	if !ok || t.refLoader != now.loader {
		return element{}, stale
	}
	world, err := t.world(ctx)
	if err != nil {
		return element{}, err
	}
	var resolved struct{ Object struct{ ObjectID string } }
	err = t.cdp.invoke(ctx, t.session, "DOM.resolveNode", object{"backendNodeId": node, "executionContextId": world}, &resolved)
	var refused *cdpError
	if errors.As(err, &refused) {
		return element{}, stale
	}
	return element{node, resolved.Object.ObjectID}, err
}

// apply calls one of the functions below on an element.
func (t *tab) apply(ctx context.Context, el element, function string, result any, args ...any) error {
	arguments := make([]object, 0, len(args))
	for _, a := range args {
		arguments = append(arguments, object{"value": a})
	}
	var e evaluated
	if err := t.cdp.invoke(ctx, t.session, "Runtime.callFunctionOn", object{"objectId": el.object, "functionDeclaration": function,
		"arguments": arguments, "returnByValue": true}, &e); err != nil {
		return err
	}
	return e.into(result)
}

const (
	// hitJS: does a click at x, y reach this element? Not when something covers it,
	// and not when it lands in a frame, whose website nobody checked.
	hitJS = `function(x, y) {
		if (this.disabled) return false;
		let hit = document.elementFromPoint(x, y);
		while (hit && hit.shadowRoot) {
			const inner = hit.shadowRoot.elementFromPoint(x, y);
			if (!inner || inner === hit) break;
			hit = inner;
		}
		if (!hit || ['IFRAME', 'FRAME', 'OBJECT', 'EMBED'].includes(hit.tagName)) return false;
		if (hit.closest('label') && hit.closest('label').control === this) return true;
		for (let n = hit; n; n = n.parentNode || n.host) if (n === this) return true;
		return false;
	}`
	// editJS: does typing go to this element? clear selects what it has.
	editJS = `function(clear) {
		const root = this.getRootNode();
		const field = this.tagName === 'TEXTAREA' || this.isContentEditable ||
			this.tagName === 'INPUT' && !['file', 'button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'range', 'color', 'hidden'].includes(this.type);
		if (!field || this.disabled || this.readOnly || root.activeElement !== this) return false;
		if (clear) {
			if (this.select) this.select(); else getSelection().selectAllChildren(this);
			document.execCommand('delete');
		}
		return true;
	}`
	selectJS = `function(values) {
		if (this.tagName !== 'SELECT' || this.disabled || values.length > 1 && !this.multiple) return false;
		const chosen = values.map(v => [...this.options].find(o => !o.disabled && (o.value === v || o.label.trim() === v)));
		if (chosen.includes(undefined)) return false;
		for (const o of this.options) o.selected = chosen.includes(o);
		this.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
		this.dispatchEvent(new Event('change', {bubbles: true}));
		return true;
	}`
	scrollJS   = `function(x, y) { this.scrollBy({left: x, top: y, behavior: 'instant'}); }`
	fileJS     = `function() { return this.tagName === 'INPUT' && this.type === 'file' && !this.disabled; }`
	scrollRoot = `document.scrollingElement || document.documentElement`
)

func (t *tab) click(ctx context.Context, now page, ref string) error {
	el, err := t.element(ctx, now, ref)
	if err != nil {
		return err
	}
	hidden := fail(CodeNotActionable, "the element is not visible, is disabled, or something covers it")
	var refused *cdpError
	if err := t.cdp.invoke(ctx, t.session, "DOM.scrollIntoViewIfNeeded", object{"backendNodeId": el.node}, nil); errors.As(err, &refused) {
		return hidden
	} else if err != nil {
		return err
	}
	var boxes struct{ Quads [][]float64 }
	if err := t.cdp.invoke(ctx, t.session, "DOM.getContentQuads", object{"backendNodeId": el.node}, &boxes); errors.As(err, &refused) {
		return hidden
	} else if err != nil {
		return err
	}
	for _, q := range boxes.Quads {
		if len(q) != 8 {
			continue
		}
		x, y := (q[0]+q[2]+q[4]+q[6])/4, (q[1]+q[3]+q[5]+q[7])/4
		var hit bool
		if err := t.apply(ctx, el, hitJS, &hit, x, y); err != nil {
			return err
		}
		if hit {
			return t.press(ctx, x, y)
		}
	}
	return hidden
}

// press sends the whole click before it waits, so that being cancelled never
// leaves the button down.
func (t *tab) press(ctx context.Context, x, y float64) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	t.mu.Lock()
	popups := t.popups
	t.mu.Unlock()
	var answers []<-chan cdpMessage
	for _, kind := range []string{"mouseMoved", "mousePressed", "mouseReleased"} {
		p := object{"type": kind, "x": x, "y": y}
		if kind != "mouseMoved" {
			p["button"], p["clickCount"] = "left", 1
		}
		answer, err := t.cdp.start(t.session, "Input.dispatchMouseEvent", p)
		if err != nil {
			return err
		}
		answers = append(answers, answer)
	}
	for _, answer := range answers {
		// The page is held inside a click that opens a popup, until that is gone.
		// A refusal here is a page that the click has already replaced.
		var refused *cdpError
		if err := t.finishUnless(ctx, answer, nil, func() bool { return t.popups != popups }); err != nil && !errors.As(err, &refused) {
			return err
		}
	}
	return nil
}

func (t *tab) typeText(ctx context.Context, now page, a *TypeAction) error {
	el, err := t.element(ctx, now, a.Ref)
	if err != nil {
		return err
	}
	var refused *cdpError
	if err := t.cdp.invoke(ctx, t.session, "DOM.focus", object{"backendNodeId": el.node}, nil); err != nil && !errors.As(err, &refused) {
		return err
	}
	var ok bool
	if err := t.apply(ctx, el, editJS, &ok, a.Clear); err != nil {
		return err
	}
	if !ok {
		return fail(CodeNotActionable, "the element takes no text")
	}
	if a.Text == "" {
		return nil
	}
	return t.cdp.invoke(ctx, t.session, "Input.insertText", object{"text": a.Text}, nil)
}

func (t *tab) choose(ctx context.Context, now page, a *SelectAction) error {
	el, err := t.element(ctx, now, a.Ref)
	if err != nil {
		return err
	}
	var ok bool
	if err := t.apply(ctx, el, selectJS, &ok, a.Values); err != nil {
		return err
	}
	if !ok {
		return fail(CodeNotActionable, "the element has no such option")
	}
	return nil
}

func (t *tab) scroll(ctx context.Context, now page, a *ScrollAction) error {
	if a.Ref != "" {
		el, err := t.element(ctx, now, a.Ref)
		if err != nil {
			return err
		}
		var refused *cdpError
		if err := t.cdp.invoke(ctx, t.session, "DOM.scrollIntoViewIfNeeded", object{"backendNodeId": el.node}, nil); errors.As(err, &refused) {
			return fail(CodeNotActionable, "the element is not visible")
		} else if err != nil {
			return err
		}
		return t.apply(ctx, el, scrollJS, nil, a.DeltaX, a.DeltaY)
	}
	world, err := t.world(ctx)
	if err != nil {
		return err
	}
	var root struct{ Result struct{ ObjectID string } }
	if err := t.cdp.invoke(ctx, t.session, "Runtime.evaluate", object{"contextId": world, "expression": scrollRoot}, &root); err != nil {
		return err
	}
	return t.apply(ctx, element{object: root.Result.ObjectID}, scrollJS, nil, a.DeltaX, a.DeltaY)
}

func (t *tab) upload(ctx context.Context, now page, a *UploadAction) error {
	path, err := t.policy.file(a.FileID, now.origin)
	if err != nil {
		return err
	}
	// The element belongs to the page of now, so the file can't reach another one.
	el, err := t.element(ctx, now, a.Ref)
	if err != nil {
		return err
	}
	var ok bool
	if err := t.apply(ctx, el, fileJS, &ok); err != nil {
		return err
	}
	if !ok {
		return fail(CodeNotActionable, "the element is not a file field")
	}
	err = t.cdp.invoke(ctx, t.session, "DOM.setFileInputFiles", object{"backendNodeId": el.node, "files": []string{path}}, nil)
	var refused *cdpError
	if errors.As(err, &refused) {
		return fail(CodeNotActionable, "the page did not take the file") // the browser's words may have the path
	}
	return err
}

func (t *tab) screenshot(ctx context.Context) (*ScreenshotResult, error) {
	var shot struct{ Data string }
	if err := t.cdp.invoke(ctx, t.session, "Page.captureScreenshot", object{"format": "png"}, &shot); err != nil {
		return nil, err
	}
	if base64.StdEncoding.DecodedLen(len(shot.Data)) > maxScreenshotBytes {
		return nil, fail(CodeTooLarge, "the screenshot is larger than %d bytes", maxScreenshotBytes)
	}
	data, err := base64.StdEncoding.DecodeString(shot.Data)
	if err != nil {
		return nil, err
	}
	return &ScreenshotResult{MIMEType: "image/png", TotalBytes: uint32(len(data)),
		Chunks: uint32((len(data) + MaxScreenshotChunkBytes - 1) / MaxScreenshotChunkBytes), data: data}, nil
}

type axValue struct{ Value any }

func (v *axValue) String() string {
	if v == nil || v.Value == nil {
		return ""
	}
	return short(fmt.Sprint(v.Value))
}

func short(s string) string {
	s = strings.TrimSpace(s)
	if r := []rune(s); len(r) > maxNodeText {
		return string(r[:maxNodeText]) + "…"
	}
	return s
}

type axNode struct {
	NodeID     string
	Ignored    bool
	Role, Name *axValue
	Value      *axValue
	Properties []struct {
		Name  string
		Value axValue
	}
	ParentID         string
	ChildIDs         []string
	BackendDOMNodeID int64
}

func (t *tab) snapshot(ctx context.Context, now page) (*SnapshotResult, error) {
	var tree struct{ Nodes []axNode }
	if err := t.cdp.invoke(ctx, t.session, "Accessibility.getFullAXTree", nil, &tree); err != nil {
		return nil, err
	}
	// The tree and the refs must be of the page that was checked.
	if after, err := t.page(ctx); err != nil {
		return nil, err
	} else if after != now {
		return nil, fail(CodeStaleRef, "the page changed meanwhile; take a new snapshot")
	}
	t.snapshots++
	out, refs := outline(tree.Nodes, t.snapshots)
	t.refs, t.refLoader = refs, now.loader
	return out, nil
}

// outline is the tree in the order of the page, without what is only layout.
func outline(nodes []axNode, snapshot int) (*SnapshotResult, map[string]int64) {
	out, refs := &SnapshotResult{Nodes: []SnapshotNode{}}, map[string]int64{}
	byID := make(map[string]*axNode, len(nodes))
	for i := range nodes {
		byID[nodes[i].NodeID] = &nodes[i]
	}
	type step struct {
		id, parentName string
		depth          uint32
	}
	var todo []step
	for i := range nodes {
		if n := &nodes[i]; n.ParentID == "" || byID[n.ParentID] == nil {
			todo = append(todo, step{id: n.NodeID})
		}
	}
	slices.Reverse(todo)
	size := 0
	for len(todo) > 0 {
		s := todo[len(todo)-1]
		todo = todo[:len(todo)-1]
		n := byID[s.id]
		if n == nil {
			continue
		}
		delete(byID, s.id) // each once, whatever the browser says
		role, name, depth := n.Role.String(), n.Name.String(), s.depth
		plain := role == "none" || role == "generic" || role == "InlineTextBox" || role == ""
		if !n.Ignored && !(plain && name == "") && role != "InlineTextBox" && !(role == "StaticText" && (name == "" || name == s.parentName)) {
			node := SnapshotNode{Role: role, Name: name, Value: n.Value.String(), Depth: depth}
			for _, p := range n.Properties {
				switch p.Name {
				case "disabled":
					node.Disabled = p.Value.Value == true
				case "checked":
					node.Checked = p.Value.String() == "true"
				}
			}
			if n.BackendDOMNodeID != 0 && role != "Iframe" && role != "StaticText" && role != "RootWebArea" {
				node.Ref = fmt.Sprintf("s%de%d", snapshot, len(refs)+1)
			}
			b, err := json.Marshal(node)
			if size += len(b) + 1; err != nil || size > maxSnapshotBytes || len(out.Nodes) == maxNodes {
				out.Truncated = true
				break
			}
			if node.Ref != "" {
				refs[node.Ref] = n.BackendDOMNodeID
			}
			if role == "RootWebArea" && out.Title == "" {
				out.Title = name
			}
			out.Nodes = append(out.Nodes, node)
			depth++
		}
		if name == "" {
			name = s.parentName
		}
		for _, child := range slices.Backward(n.ChildIDs) {
			todo = append(todo, step{child, name, depth})
		}
	}
	return out, refs
}
