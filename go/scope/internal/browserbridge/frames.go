// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"time"
)

// A page can have iframes of other websites. The owner's approval of a page
// doesn't cover them: what they show stays out of snapshots, waits and
// screenshots, and no action reaches into them.

// maxFrames is how many frames of a page are looked at. The rest count as frames
// of an unknown website.
const maxFrames = 100

// document is what a frame shows now, as the browser says, not as events told.
type document struct {
	frame, loader string
	// parent is the frame around it; empty for the page itself.
	parent string
	// origin is the one that the browser enforces, so "" for a sandboxed frame,
	// whatever its address is.
	origin string
}

type frameTree struct {
	Frame       struct{ ID, LoaderID string }
	ChildFrames []frameTree
}

// frameList has the page first, and each frame after the one around it. Chrome
// leaves out the frames that run in another process, which are of other sites.
func (t *tab) frameList(ctx context.Context) ([]document, error) {
	var tree struct{ FrameTree frameTree }
	if err := t.cdp.invoke(ctx, t.session, "Page.getFrameTree", nil, &tree); err != nil {
		return nil, err
	}
	var out []document
	var add func(f frameTree, parent string)
	add = func(f frameTree, parent string) {
		out = append(out, document{frame: f.Frame.ID, loader: f.Frame.LoaderID, parent: parent})
		for _, child := range f.ChildFrames {
			add(child, f.Frame.ID)
		}
	}
	add(tree.FrameTree, "")
	return out, nil
}

// world is where this package's own functions run: the page can't change what
// they use, or see them.
func (t *tab) world(ctx context.Context, frame string) (int64, error) {
	var w struct{ ExecutionContextID int64 }
	err := t.cdp.invoke(ctx, t.session, "Page.createIsolatedWorld", object{"frameId": frame, "worldName": isolatedWorld}, &w)
	return w.ExecutionContextID, err
}

const (
	originJS = `self.origin`
	textJS   = `({origin: self.origin, text: document.body ? document.body.innerText : ""})`
)

func (t *tab) evaluate(ctx context.Context, frame, expression string, result any) error {
	world, err := t.world(ctx, frame)
	if err != nil {
		return err
	}
	var e evaluated
	if err := t.cdp.invoke(ctx, t.session, "Runtime.evaluate", object{"contextId": world, "returnByValue": true, "expression": expression}, &e); err != nil {
		return err
	}
	return e.into(result)
}

func (t *tab) originOf(ctx context.Context, frame string) (string, error) {
	var origin string
	if err := t.evaluate(ctx, frame, originJS, &origin); err != nil {
		return "", err
	}
	return originOrNone(origin), nil
}

// page is the tab's own document.
func (t *tab) page(ctx context.Context) (document, error) {
	for try := 0; ; try++ {
		list, err := t.frameList(ctx)
		if err == nil {
			list[0].origin, err = t.originOf(ctx, t.target)
		}
		// A page that is just changing has no world for a moment.
		var refused *cdpError
		if err == nil {
			return list[0], nil
		} else if !errors.As(err, &refused) || try == 3 {
			return document{}, err
		}
		select {
		case <-time.After(50 * time.Millisecond):
		case <-ctx.Done():
			return document{}, ctx.Err()
		}
	}
}

// approvedDocuments are the page and the frames in it that the owner approved.
// One inside a frame that isn't approved is not among them.
func (t *tab) approvedDocuments(ctx context.Context) (approved, all []document, err error) {
	if all, err = t.frameList(ctx); err != nil {
		return nil, nil, err
	}
	for i := range all {
		d := &all[i]
		inside := func(a document) bool { return a.frame == d.parent }
		if i >= maxFrames || i > 0 && !slices.ContainsFunc(approved, inside) {
			continue
		}
		var refused *cdpError
		if d.origin, err = t.originOf(ctx, d.frame); err != nil && !errors.As(err, &refused) {
			return nil, nil, err
		}
		if err == nil && t.approved(d.origin) {
			approved = append(approved, *d)
		} else if i == 0 {
			return nil, nil, refuse(CodeOriginApprovalRequired, "the tab is not on a website that the owner has approved")
		}
	}
	return approved, all, nil
}

// shows is whether the page, or an approved frame in it, has the text.
func (t *tab) shows(ctx context.Context, text string) bool {
	approved, _, err := t.approvedDocuments(ctx)
	if err != nil {
		return false
	}
	for _, d := range approved {
		var now struct{ Origin, Text string }
		if t.evaluate(ctx, d.frame, textJS, &now) == nil && originOrNone(now.Origin) == d.origin && strings.Contains(now.Text, text) {
			return true
		}
	}
	return false
}

// domNode is a node of the DOM, with shadow trees and the documents of frames.
type domNode struct {
	NodeName      string
	BackendNodeID int64
	// FrameID is there also when the frame runs in another process.
	FrameID         string
	Attributes      []string
	Children        []domNode
	ShadowRoots     []domNode
	ContentDocument *domNode
}

func (n *domNode) attribute(name string) string {
	for i := 0; i+1 < len(n.Attributes); i += 2 {
		if strings.EqualFold(n.Attributes[i], name) {
			return n.Attributes[i+1]
		}
	}
	return ""
}

var frameOwners = []string{"IFRAME", "FRAME", "OBJECT", "EMBED", "FENCEDFRAME", "PORTAL"}

// walk calls visit for each node; it doesn't enter a node where visit is false.
func (n *domNode) walk(visit func(*domNode) bool) {
	if !visit(n) {
		return
	}
	for _, list := range [][]domNode{n.ShadowRoots, n.Children} {
		for i := range list {
			list[i].walk(visit)
		}
	}
	if n.ContentDocument != nil {
		n.ContentDocument.walk(visit)
	}
}

func (t *tab) dom(ctx context.Context) (*domNode, error) {
	var d struct{ Root domNode }
	err := t.cdp.invoke(ctx, t.session, "DOM.getDocument", object{"depth": -1, "pierce": true}, &d)
	return &d.Root, err
}

// onlyApproved is whether everything that the page shows is of approved websites.
// A frame that isn't laid out shows nothing; any other counts, also outside of
// the visible part, as the page may scroll at any time.
func (t *tab) onlyApproved(ctx context.Context) (bool, error) {
	approved, all, err := t.approvedDocuments(ctx)
	if err != nil {
		return false, err
	}
	root, err := t.dom(ctx)
	if err != nil {
		return false, err
	}
	isApproved := func(frame string) bool {
		return slices.ContainsFunc(approved, func(d document) bool { return d.frame == frame })
	}
	seen := map[string]bool{}
	var others []int64
	root.walk(func(n *domNode) bool {
		if n.FrameID == "" && n.NodeName != "FENCEDFRAME" || !slices.Contains(frameOwners, n.NodeName) {
			return true
		}
		seen[n.FrameID] = true
		if isApproved(n.FrameID) {
			return true
		}
		others = append(others, n.BackendNodeID)
		return false
	})
	for _, d := range all[1:] {
		// A frame whose element wasn't found, so nobody knows whether it shows.
		if !isApproved(d.frame) && isApproved(d.parent) && !seen[d.frame] {
			return false, nil
		}
	}
	for _, owner := range others {
		if shown, err := t.laidOut(ctx, owner); shown || err != nil {
			return false, err
		}
	}
	return true, nil
}

func (t *tab) laidOut(ctx context.Context, node int64) (bool, error) {
	quads, err := t.quads(ctx, object{"backendNodeId": node})
	for _, q := range quads {
		if len(q) != 8 || max(q[0], q[2], q[4], q[6]) > min(q[0], q[2], q[4], q[6]) && max(q[1], q[3], q[5], q[7]) > min(q[1], q[3], q[5], q[7]) {
			return true, nil
		}
	}
	return false, err
}

// quads are the areas of an element in the tab; none when it has no layout.
func (t *tab) quads(ctx context.Context, element object) ([][]float64, error) {
	var boxes struct{ Quads [][]float64 }
	err := t.cdp.invoke(ctx, t.session, "DOM.getContentQuads", element, &boxes)
	var refused *cdpError
	if errors.As(err, &refused) {
		return nil, nil
	}
	return boxes.Quads, err
}

// node is an element in one document. A frame that loads another one has another
// loader, also when the address is the same.
type node struct {
	frame, loader string
	id            int64 // backendNodeId
}

// maxRefs is how many elements are remembered.
const maxRefs = 100_000

func (t *tab) refFor(n node, name func(int) string) string {
	if ref, ok := t.refOf[n]; ok {
		return ref
	}
	t.lastRef++
	ref := name(t.lastRef)
	t.refs[ref], t.refOf[n] = n, ref
	return ref
}

// forget drops the refs that keep doesn't want.
func (t *tab) forget(keep func(node) bool) {
	for ref, n := range t.refs {
		if !keep(n) {
			delete(t.refs, ref)
			delete(t.refOf, n)
		}
	}
}

// element is an element that is still in its document.
type element struct {
	object string // in the isolated world of the document
	// origin is that of its document, and frames are the document's frame and those
	// around it, up to the page.
	origin string
	frames []document
}

// hereJS gives the origin of the document that has the element now.
const hereJS = `function() { return this.isConnected && this.ownerDocument === document ? self.origin : ''; }`

// element finds what a ref stands for, and checks the document that it is in and
// everything around that.
func (t *tab) element(ctx context.Context, ref string) (*element, error) {
	gone := refuse(CodeInvalidRequest, "this element is gone; take a new snapshot")
	n, ok := t.refs[ref]
	if !ok {
		return nil, gone
	}
	list, err := t.frameList(ctx)
	if err != nil {
		return nil, err
	}
	el := &element{}
	for frame := n.frame; frame != ""; {
		i := slices.IndexFunc(list, func(d document) bool { return d.frame == frame })
		if i < 0 {
			return nil, gone
		}
		el.frames = append(el.frames, list[i])
		frame = list[i].parent
	}
	if el.frames[0].loader != n.loader {
		return nil, gone
	}
	var refused *cdpError
	for i := range el.frames {
		d := &el.frames[i]
		if d.origin, err = t.originOf(ctx, d.frame); errors.As(err, &refused) {
			return nil, gone
		} else if err != nil {
			return nil, err
		}
		if !t.approved(d.origin) {
			return nil, refuse(CodeOriginApprovalRequired, "the element is in a frame of a website that the owner has not approved")
		}
	}
	if el.object, err = t.resolve(ctx, n.frame, n.id); err == nil {
		err = t.apply(ctx, el.object, hereJS, &el.origin)
	}
	switch {
	case errors.As(err, &refused):
		return nil, gone
	case err != nil:
		return nil, err
	case el.origin == "":
		return nil, gone
	case originOrNone(el.origin) != el.frames[0].origin:
		return nil, refuse(CodeOriginApprovalRequired, "the frame of the element has just changed")
	}
	return el, nil
}

// resolve gives a node to the isolated world of its document. Chrome refuses a
// node of any other document.
func (t *tab) resolve(ctx context.Context, frame string, id int64) (string, error) {
	world, err := t.world(ctx, frame)
	if err != nil {
		return "", err
	}
	var resolved struct{ Object struct{ ObjectID string } }
	err = t.cdp.invoke(ctx, t.session, "DOM.resolveNode", object{"backendNodeId": id, "executionContextId": world}, &resolved)
	return resolved.Object.ObjectID, err
}

type evaluated struct {
	Result           struct{ Value json.RawMessage }
	ExceptionDetails *struct{ Text string }
}

func (e evaluated) into(result any) error {
	if e.ExceptionDetails != nil {
		return fail(CodeInvalidRequest, "the page did not allow it")
	}
	if result == nil {
		return nil
	}
	return json.Unmarshal(e.Result.Value, result)
}

// apply calls one of this package's functions on an element.
func (t *tab) apply(ctx context.Context, el, function string, result any, args ...any) error {
	arguments := make([]object, 0, len(args))
	for _, a := range args {
		arguments = append(arguments, object{"value": a})
	}
	var e evaluated
	if err := t.cdp.invoke(ctx, t.session, "Runtime.callFunctionOn", object{"objectId": el, "functionDeclaration": function,
		"arguments": arguments, "returnByValue": true}, &e); err != nil {
		return err
	}
	return e.into(result)
}

// place is where the top left corner of a document is in the tab. frames starts
// with the document's own frame; owner is the element of that in the frame around it.
func (t *tab) place(ctx context.Context, frames []document) (x, y float64, owner string, err error) {
	if len(frames) < 2 {
		return 0, 0, "", nil
	}
	var in struct{ BackendNodeID int64 }
	if err := t.cdp.invoke(ctx, t.session, "DOM.getFrameOwner", object{"frameId": frames[0].frame}, &in); err != nil {
		return 0, 0, "", err
	}
	var box struct{ Model struct{ Content []float64 } }
	if err := t.cdp.invoke(ctx, t.session, "DOM.getBoxModel", object{"backendNodeId": in.BackendNodeID}, &box); err != nil {
		return 0, 0, "", err
	}
	if len(box.Model.Content) != 8 {
		return 0, 0, "", &cdpError{Message: "a frame without an area"}
	}
	owner, err = t.resolve(ctx, frames[1].frame, in.BackendNodeID)
	return box.Model.Content[0], box.Model.Content[1], owner, err
}

// reaches is whether a click at x, y in the tab gets to the element: nothing
// covers it in its own document, or its frame in those around it.
func (t *tab) reaches(ctx context.Context, el *element, x, y float64) (bool, error) {
	target := el.object
	for i := range el.frames {
		left, top, owner, err := t.place(ctx, el.frames[i:])
		var hit bool
		if err == nil {
			err = t.apply(ctx, target, hitJS, &hit, x-left, y-top)
		}
		var refused *cdpError
		if errors.As(err, &refused) {
			return false, nil
		}
		if !hit || err != nil {
			return false, err
		}
		target = owner
	}
	return true, nil
}

// focused is whether a key goes to the element, and not to another one or into
// another frame.
func (t *tab) focused(ctx context.Context, el *element) (bool, error) {
	target := el.object
	for i := range el.frames {
		var ok bool
		if err := t.apply(ctx, target, focusedJS, &ok); err != nil || !ok {
			return false, err
		}
		if i+1 < len(el.frames) {
			_, _, owner, err := t.place(ctx, el.frames[i:])
			if err != nil {
				return false, err
			}
			target = owner
		}
	}
	return true, nil
}
