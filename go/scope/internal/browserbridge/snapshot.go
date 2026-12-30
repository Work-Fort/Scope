// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

const (
	maxNodes    = 5000
	maxNodeText = 500
	// maxSnapshotBytes leaves room in a frame for the rest of the response.
	maxSnapshotBytes = MaxResponseBytes - 64<<10
	// tries is how often a snapshot or a screenshot is taken of a page that changes
	// meanwhile.
	tries = 3
)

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

// states are the properties of a node that are ARIA states.
var states = []string{"busy", "checked", "disabled", "expanded", "focused", "invalid", "modal", "multiselectable", "pressed",
	"readonly", "required", "selected"}

func (n *axNode) states() (out []string) {
	for _, p := range n.Properties {
		name := strings.ToLower(p.Name)
		if !slices.Contains(states, name) {
			continue
		}
		switch p.Value.String() {
		case "", "false":
		case "mixed":
			out = append(out, "mixed")
		default:
			out = append(out, name)
		}
	}
	return out
}

// outline is a snapshot in the making.
type outline struct {
	tab *tab
	out *browserv1.BrowserSnapshot
	// trees are the accessibility trees of the approved documents.
	trees map[string][]axNode
	docs  map[string]document
	// owners are the elements that have a frame, approved or not, and passwords the
	// password fields.
	owners    map[int64]string
	passwords map[int64]bool
	size      int
}

func (t *tab) snapshot(ctx context.Context) (*browserv1.BrowserSnapshot, error) {
	for range tries {
		docs, _, err := t.approvedDocuments(ctx)
		if err != nil {
			return nil, err
		}
		root, err := t.dom(ctx)
		if err != nil {
			return nil, err
		}
		o := &outline{tab: t, out: &browserv1.BrowserSnapshot{TargetOrigin: docs[0].origin}, trees: map[string][]axNode{},
			docs: map[string]document{}, owners: map[int64]string{}, passwords: map[int64]bool{}}
		root.walk(func(n *domNode) bool {
			if slices.Contains(frameOwners, n.NodeName) && (n.FrameID != "" || n.NodeName == "FENCEDFRAME") {
				o.owners[n.BackendNodeID] = n.FrameID
			}
			if n.NodeName == "INPUT" && strings.EqualFold(n.attribute("type"), "password") {
				o.passwords[n.BackendNodeID] = true
			}
			return true
		})
		for _, d := range docs {
			// Without frameId, Chrome would choose what the tree covers.
			var tree struct{ Nodes []axNode }
			if err := t.cdp.invoke(ctx, t.session, "Accessibility.getFullAXTree", object{"frameId": d.frame}, &tree); err != nil {
				if d.parent == "" {
					return nil, err
				}
				continue // the frame is gone, which shows below
			}
			o.docs[d.frame], o.trees[d.frame] = d, tree.Nodes
		}
		// The trees must be of the documents that were checked.
		after, _, err := t.approvedDocuments(ctx)
		if err != nil {
			return nil, err
		}
		if !slices.Equal(docs, after) {
			continue
		}
		t.forget(func(n node) bool {
			return len(t.refs) < maxRefs && slices.ContainsFunc(docs, func(d document) bool { return d.frame == n.frame && d.loader == n.loader })
		})
		o.add(docs[0].frame, "")
		return o.out, nil
	}
	return nil, refuse(CodeInvalidRequest, "the page changes all the time; try again later")
}

// add appends a document in the order of the page, without what is only layout.
// It is false when there is no more room.
func (o *outline) add(frame, parentRef string) bool {
	nodes := o.trees[frame]
	delete(o.trees, frame) // each once, whatever the browser says
	doc := o.docs[frame]
	byID := make(map[string]*axNode, len(nodes))
	for i := range nodes {
		byID[nodes[i].NodeID] = &nodes[i]
	}
	type step struct{ id, parentName, parentRef string }
	var todo []step
	for i := range nodes {
		if n := &nodes[i]; n.ParentID == "" || byID[n.ParentID] == nil {
			todo = append(todo, step{id: n.NodeID, parentRef: parentRef})
		}
	}
	slices.Reverse(todo)
	for len(todo) > 0 {
		s := todo[len(todo)-1]
		todo = todo[:len(todo)-1]
		n := byID[s.id]
		if n == nil {
			continue
		}
		delete(byID, s.id)
		inner, isOwner := o.owners[n.BackendDOMNodeID]
		if _, approved := o.docs[inner]; isOwner && !approved {
			continue
		}
		role, name, ref := n.Role.String(), n.Name.String(), s.parentRef
		plain := role == "none" || role == "generic" || role == "InlineTextBox" || role == ""
		if !n.Ignored && !(plain && name == "") && role != "InlineTextBox" && !(role == "StaticText" && (name == "" || name == s.parentName)) {
			item := &browserv1.BrowserSnapshotNode{ParentRef: s.parentRef, Role: role, Name: name, States: n.states()}
			if !o.passwords[n.BackendDOMNodeID] {
				item.Value = n.Value.String()
			}
			if n.BackendDOMNodeID != 0 && role != "StaticText" && role != "RootWebArea" {
				item.ElementRef = o.tab.refFor(node{doc.frame, doc.loader, n.BackendDOMNodeID}, func(i int) string { return fmt.Sprint("e", i) })
				ref = item.ElementRef
			}
			if o.size += browserv1.FieldSize(item); o.size > maxSnapshotBytes || len(o.out.Nodes) == maxNodes {
				o.out.Truncated = true
				return false
			}
			if role == "RootWebArea" && doc.parent == "" && o.out.Title == "" {
				o.out.Title = name
			}
			o.out.Nodes = append(o.out.Nodes, item)
		}
		if o.passwords[n.BackendDOMNodeID] {
			continue // the text inside shows how long the password is
		}
		if isOwner {
			// What the tree of this document says about the inside doesn't count.
			if !o.add(inner, ref) {
				return false
			}
			continue
		}
		if name == "" {
			name = s.parentName
		}
		for _, child := range slices.Backward(n.ChildIDs) {
			todo = append(todo, step{child, name, ref})
		}
	}
	return true
}
