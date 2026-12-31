// SPDX-License-Identifier: Apache-2.0

package browserbridge

import (
	"context"
	"errors"

	"github.com/Work-Fort/Scope/go/scope/internal/wire/browserv1"
)

const (
	// hitJS: does a click at x, y reach this element? Not when something covers it,
	// and not when it lands in a frame, unless this is the element of that frame:
	// see reaches.
	hitJS = `function(x, y) {
		if (this.disabled) return false;
		let hit = document.elementFromPoint(x, y);
		while (hit && hit.shadowRoot) {
			const inner = hit.shadowRoot.elementFromPoint(x, y);
			if (!inner || inner === hit) break;
			hit = inner;
		}
		if (!hit) return false;
		if (['IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'FENCEDFRAME'].includes(hit.tagName)) return hit === this;
		if (hit.closest('label') && hit.closest('label').control === this) return true;
		for (let n = hit; n; n = n.parentNode || n.host) if (n === this) return true;
		return false;
	}`
	// editJS: does typing go to this element? replace empties it; otherwise the text
	// goes after what is there. Some types of <input> have no place for that.
	editJS = `function(replace) {
		const root = this.getRootNode();
		const field = this.tagName === 'TEXTAREA' || this.isContentEditable ||
			this.tagName === 'INPUT' && !['file', 'button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'range', 'color', 'hidden'].includes(this.type);
		if (!field || this.disabled || this.readOnly || root.activeElement !== this) return false;
		if (this.select) this.select(); else getSelection().selectAllChildren(this);
		if (replace) document.execCommand('delete');
		else if (!this.select) getSelection().collapseToEnd();
		else try { this.setSelectionRange(this.value.length, this.value.length); } catch {
			const type = this.type;
			this.type = 'text';
			this.setSelectionRange(this.value.length, this.value.length);
			this.type = type;
		}
		return root.activeElement === this;
	}`
	// focusedJS: does a key go to this element?
	focusedJS = `function() { return this.isConnected && this.getRootNode().activeElement === this; }`
	selectJS  = `function(values) {
		if (this.tagName !== 'SELECT' || this.disabled || values.length > 1 && !this.multiple) return false;
		const chosen = values.map(v => [...this.options].find(o => !o.disabled && (o.value === v || o.label.trim() === v)));
		if (chosen.includes(undefined)) return false;
		if (!values.length) this.selectedIndex = -1;
		else for (const o of this.options) o.selected = chosen.includes(o);
		this.dispatchEvent(new Event('input', {bubbles: true, composed: true}));
		this.dispatchEvent(new Event('change', {bubbles: true}));
		return true;
	}`
	scrollJS   = `function(x, y) { this.scrollBy({left: x, top: y, behavior: 'instant'}); }`
	fileJS     = `function(several) { return this.tagName === 'INPUT' && this.type === 'file' && !this.disabled && (this.multiple || !several); }`
	scrollRoot = `document.scrollingElement || document.documentElement`
)

func (t *tab) click(ctx context.Context, el *element) error {
	hidden := fail(CodeInvalidRequest, "the element is not visible, is disabled, or something covers it")
	if err := t.show(ctx, el, hidden); err != nil {
		return err
	}
	quads, err := t.quads(ctx, object{"objectId": el.object})
	if err != nil {
		return err
	}
	for _, q := range quads {
		if len(q) != 8 {
			continue
		}
		x, y := (q[0]+q[2]+q[4]+q[6])/4, (q[1]+q[3]+q[5]+q[7])/4
		if hit, err := t.reaches(ctx, el, x, y); err != nil {
			return err
		} else if !hit {
			continue
		}
		mouse := func(kind string) object {
			p := object{"type": kind, "x": x, "y": y}
			if kind != "mouseMoved" {
				p["button"], p["clickCount"] = "left", 1
			}
			return p
		}
		return t.input(ctx, "Input.dispatchMouseEvent", mouse("mouseMoved"), mouse("mousePressed"), mouse("mouseReleased"))
	}
	return hidden
}

func (t *tab) show(ctx context.Context, el *element, hidden *Error) error {
	err := t.cdp.invoke(ctx, t.session, "DOM.scrollIntoViewIfNeeded", object{"objectId": el.object}, nil)
	var refused *cdpError
	if errors.As(err, &refused) {
		return hidden
	}
	return err
}

// input sends all events before it waits, so that being cancelled never leaves a
// button or a key down.
func (t *tab) input(ctx context.Context, method string, events ...object) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	t.mu.Lock()
	popups := t.popups
	t.mu.Unlock()
	var answers []<-chan cdpMessage
	for _, p := range events {
		answer, err := t.cdp.start(t.session, method, p)
		if err != nil {
			return err
		}
		answers = append(answers, answer)
	}
	for _, answer := range answers {
		// The page is held inside an event that opens a popup, until that is gone.
		// A refusal here is a page that the event has already replaced.
		var refused *cdpError
		if err := t.finishUnless(ctx, answer, nil, func() bool { return t.popups != popups }); err != nil && !errors.As(err, &refused) {
			return err
		}
	}
	return nil
}

func (t *tab) typeText(ctx context.Context, el *element, a *browserv1.BrowserTypeAction) error {
	var refused *cdpError
	if err := t.cdp.invoke(ctx, t.session, "DOM.focus", object{"objectId": el.object}, nil); err != nil && !errors.As(err, &refused) {
		return err
	}
	var ok bool
	if err := t.apply(ctx, el.object, editJS, &ok, a.GetReplace()); err != nil {
		return err
	}
	if !ok {
		return fail(CodeInvalidRequest, "the element takes no text")
	}
	if a.GetText() != "" {
		if err := t.cdp.invoke(ctx, t.session, "Input.insertText", object{"text": a.GetText()}, nil); err != nil {
			return err
		}
	}
	if !a.GetSubmit() {
		return nil
	}
	// The page may have moved the focus while it was typed, even into a frame.
	if ok, err := t.focused(ctx, el); err != nil {
		return err
	} else if !ok {
		return fail(CodeInvalidRequest, "the text is there, but the element lost the focus, so Enter was not pressed")
	}
	key := func(kind string) object {
		p := object{"type": kind, "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13, "nativeVirtualKeyCode": 13}
		if kind == "keyDown" {
			p["text"] = "\r"
		}
		return p
	}
	return t.input(ctx, "Input.dispatchKeyEvent", key("keyDown"), key("keyUp"))
}

func (t *tab) choose(ctx context.Context, el *element, values []string) error {
	if values == nil {
		values = []string{}
	}
	var ok bool
	if err := t.apply(ctx, el.object, selectJS, &ok, values); err != nil {
		return err
	}
	if !ok {
		return refuse(CodeInvalidRequest, "the element has no such option")
	}
	return nil
}

func (t *tab) scroll(ctx context.Context, el *element, a *browserv1.BrowserScrollAction) error {
	if el != nil {
		if err := t.show(ctx, el, fail(CodeInvalidRequest, "the element is not visible")); err != nil {
			return err
		}
		return t.apply(ctx, el.object, scrollJS, nil, a.GetDeltaX(), a.GetDeltaY())
	}
	world, err := t.world(ctx, t.target)
	if err != nil {
		return err
	}
	var root struct{ Result struct{ ObjectID string } }
	if err := t.cdp.invoke(ctx, t.session, "Runtime.evaluate", object{"contextId": world, "expression": scrollRoot}, &root); err != nil {
		return err
	}
	return t.apply(ctx, root.Result.ObjectID, scrollJS, nil, a.GetDeltaX(), a.GetDeltaY())
}

// upload names the field by its object in the document that was checked. That is
// gone with the document, so the files can't reach another one.
func (t *tab) upload(ctx context.Context, el *element, paths []string) error {
	var ok bool
	if err := t.apply(ctx, el.object, fileJS, &ok, len(paths) > 1); err != nil {
		return err
	}
	if !ok {
		return refuse(CodeInvalidRequest, "the element is not a file field, or not one for several files")
	}
	err := t.cdp.invoke(ctx, t.session, "DOM.setFileInputFiles", object{"objectId": el.object, "files": paths}, nil)
	var refused *cdpError
	if errors.As(err, &refused) {
		return fail(CodeInvalidRequest, "the page did not take the files") // the browser's words may have the path
	}
	return err
}
