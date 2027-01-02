// SPDX-License-Identifier: Apache-2.0

/**
 * Functions that run in the shared page, in an isolated world of this extension:
 * the page can't change what they use, or see them. They are sent as source, so
 * each must stand on its own, without imports or helpers.
 */

/** Is this element still in the page itself, and the page on the origin that was checked? */
export function present(this: Node, origin: string): Element | null {
  const el = this.nodeType === Node.ELEMENT_NODE ? (this as Element) : this.parentElement;
  return el && el.isConnected && el.ownerDocument === document && self.origin === origin ? el : null;
}

/** Does a click at x, y reach this element? Not when something covers it, and never through an iframe. */
export function hit(this: Element, x: number, y: number): boolean {
  if ((this as HTMLButtonElement).disabled) return false;
  let at = document.elementFromPoint(x, y);
  while (at?.shadowRoot) {
    const inner = at.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === at) break;
    at = inner;
  }
  if (!at || ['IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'FENCEDFRAME'].includes(at.tagName)) return false;
  if (at.closest('label')?.control === this) return true;
  for (let n: Node | null = at; n; n = n.parentNode ?? (n as ShadowRoot).host ?? null) if (n === this) return true;
  return false;
}

/**
 * Types into this element, which has the focus. All in one step, so the page can't
 * move the focus elsewhere, such as into an iframe, before the text arrives.
 */
export function insert(this: HTMLElement, text: string, replace: boolean): boolean {
  const root = this.getRootNode() as Document | ShadowRoot;
  const input = this as HTMLInputElement;
  const none = ['file', 'button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'hidden'];
  const isInput = this.tagName === 'INPUT' && !none.includes(input.type);
  const isField = isInput || this.tagName === 'TEXTAREA';
  const focused = () => root.activeElement === this;
  if (!(isField || this.isContentEditable) || (isField && (input.disabled || input.readOnly)) || !focused()) return false;
  if (isInput && ['date', 'time', 'month', 'week', 'datetime-local', 'color', 'range'].includes(input.type)) {
    // They take a whole value, not keys.
    if (text || replace) {
      input.value = text;
      this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      this.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return !text || input.value !== '';
  }
  if (isField) {
    input.select();
    if (!replace) document.getSelection()?.collapseToEnd();
  } else {
    const selection = document.getSelection();
    selection?.selectAllChildren(this);
    if (!replace) selection?.collapseToEnd();
  }
  if (replace) {
    document.execCommand('delete');
    if (!focused()) return false;
  }
  return !text || document.execCommand('insertText', false, text);
}

/** Does Enter go to this element now? */
export function focused(this: HTMLElement): boolean {
  return (this.getRootNode() as Document | ShadowRoot).activeElement === this;
}

export function choose(this: HTMLSelectElement, values: string[]): boolean {
  if (this.tagName !== 'SELECT' || this.disabled || (values.length > 1 && !this.multiple)) return false;
  const chosen = values.map((v) => [...this.options].find((o) => !o.disabled && o.value === v));
  if (chosen.includes(undefined)) return false;
  if (this.multiple) for (const o of this.options) o.selected = chosen.includes(o);
  else this.selectedIndex = chosen[0]?.index ?? -1;
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

export function scroll(this: Element, x: number, y: number): void {
  this.scrollBy({ left: x, top: y, behavior: 'instant' });
}

export function isFileField(this: HTMLInputElement, several: boolean): boolean {
  return this.tagName === 'INPUT' && this.type === 'file' && !this.disabled && (this.multiple || !several);
}

interface Parts {
  upload: string;
  files: Blob[][];
}

/**
 * Keeps a part of a file for `attachFiles`. The browser can move blobs out of its memory, so
 * a file can be large. `this` is the global object of the isolated world.
 */
export function keepPart(this: typeof globalThis, upload: string, index: number, part: string): void {
  const world = this as typeof globalThis & { workfortParts?: Parts };
  if (world.workfortParts?.upload !== upload) world.workfortParts = { upload, files: [] };
  const text = atob(part);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  (world.workfortParts.files[index] ??= []).push(new Blob([bytes]));
}

/** Forgets what `keepPart` has kept. */
export function dropParts(this: typeof globalThis, upload: string): void {
  const world = this as typeof globalThis & { workfortParts?: Parts };
  if (world.workfortParts?.upload === upload) delete world.workfortParts;
}

/** Checks the document once more and puts all files into the field, with nothing in between. */
export function attachFiles(this: HTMLInputElement, origin: string, upload: string, files: { name: string; mimeType: string }[]): boolean {
  const world = globalThis as typeof globalThis & { workfortParts?: Parts };
  const parts = world.workfortParts;
  delete world.workfortParts;
  if (!this.isConnected || this.ownerDocument !== document || self.origin !== origin) return false;
  if (this.tagName !== 'INPUT' || this.type !== 'file' || this.disabled || (files.length > 1 && !this.multiple)) return false;
  if (parts?.upload !== upload) return false;
  const all = new DataTransfer();
  files.forEach(({ name, mimeType }, i) => all.items.add(new File(parts.files[i] ?? [], name, { type: mimeType })));
  this.files = all.files;
  this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

interface Guard {
  undo(): void;
  intact(): boolean;
}

/**
 * Sets a style on the iframes of the page, until `unguard`. Says whether it holds for
 * all of them. `this` is the global object of the isolated world.
 */
export function guard(this: typeof globalThis, property: string, value: string, ...frames: HTMLElement[]): boolean {
  const world = this as typeof globalThis & { workfortGuard?: Guard };
  world.workfortGuard?.undo();
  const before = frames.map((f) => f.getAttribute('style'));
  for (const f of frames) {
    // A transition would delay the style, even an important one.
    f.style.setProperty('transition', 'none', 'important');
    f.style.setProperty(property, value, 'important');
  }
  let changed = false;
  const observer = new MutationObserver(() => (changed = true));
  for (const f of frames) observer.observe(f, { attributes: true, attributeFilter: ['style'] });
  const holds = () => frames.every((f) => getComputedStyle(f).getPropertyValue(property) === value);
  const undo = () => {
    clearTimeout(timer);
    observer.disconnect();
    delete world.workfortGuard;
    frames.forEach((f, i) => {
      const style = before[i];
      if (style === null || style === undefined) f.removeAttribute('style');
      else f.setAttribute('style', style);
    });
  };
  // Should this extension be gone before it can undo it.
  const timer = setTimeout(undo, 10_000);
  world.workfortGuard = { undo, intact: () => !changed && observer.takeRecords().length === 0 && holds() };
  return holds();
}

/** Did the style of `guard` hold all the time? Then it undoes it. */
export function unguard(this: typeof globalThis): boolean {
  const { workfortGuard } = this as typeof globalThis & { workfortGuard?: Guard };
  const intact = workfortGuard?.intact() ?? false;
  workfortGuard?.undo();
  return intact;
}

/**
 * Keeps the next click from opening a window through a link or a form, and
 * remembers its address for `openedLink`.
 */
export function holdLinks(this: typeof globalThis): void {
  const world = this as typeof globalThis & { workfortLinks?: { url: string; stop(): void } };
  world.workfortLinks?.stop();
  const leaves = (target: string | null | undefined) => {
    const t = (target || document.querySelector('base[target]')?.getAttribute('target') || '').toLowerCase();
    return t !== '' && !['_self', '_top', '_parent'].includes(t) && t !== window.name.toLowerCase();
  };
  const hold = (event: Event, url: string) => {
    event.preventDefault();
    if (world.workfortLinks) world.workfortLinks.url = url;
  };
  const click = (event: Event) => {
    for (const n of event.composedPath()) {
      if (!(n instanceof Element) || !['A', 'AREA'].includes(n.tagName.toUpperCase())) continue;
      const link = n as HTMLAnchorElement;
      if (link.href && !link.hasAttribute('download') && leaves(link.getAttribute('target'))) hold(event, String(link.href));
      return;
    }
  };
  const submit = (event: SubmitEvent) => {
    const form = event.target as HTMLFormElement;
    const by = event.submitter;
    if (leaves(by?.getAttribute('formtarget') ?? form.getAttribute('target'))) {
      // Its fields are lost, so there is no address to go to later.
      hold(event, 'about:blank');
    }
  };
  addEventListener('click', click, true);
  addEventListener('submit', submit, true);
  world.workfortLinks = {
    url: '',
    stop() {
      removeEventListener('click', click, true);
      removeEventListener('submit', submit, true);
      delete world.workfortLinks;
    },
  };
}

/** The address that the click wanted in a window of its own, or ''. */
export function openedLink(this: typeof globalThis): string {
  const { workfortLinks } = this as typeof globalThis & { workfortLinks?: { url: string; stop(): void } };
  const url = workfortLinks?.url ?? '';
  workfortLinks?.stop();
  return url;
}

/**
 * Does the page show nothing? Small pictures don't count, as a page that only leads on often has
 * a spinner. What can't be looked into counts as something, so that in doubt a page is not empty.
 */
export function isEmpty(this: typeof globalThis): boolean {
  const things = ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'];
  const pictures = ['IMG', 'SVG', 'CANVAS', 'VIDEO', 'IFRAME', 'FRAME', 'OBJECT', 'EMBED', 'FENCEDFRAME'];
  const visible = (el: Element) => el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  const todo: (Element | ShadowRoot)[] = [document.documentElement];
  for (let n = todo.pop(); n; n = todo.pop()) {
    const el = n instanceof Element ? n : n.host;
    const shown = visible(el);
    if (shown && [...n.childNodes].some((c) => c.nodeType === Node.TEXT_NODE && c.nodeValue?.trim())) return false;
    if (n instanceof Element) {
      const tag = n.tagName.toUpperCase();
      const { width, height } = n.getBoundingClientRect();
      const closed = tag.includes('-') && !n.shadowRoot && n.childNodes.length === 0;
      if (shown && things.includes(tag)) return false;
      if (shown && (closed ? width > 0 && height > 0 : pictures.includes(tag) && width >= 100 && height >= 100)) return false;
      if (n.shadowRoot) todo.push(n.shadowRoot);
    }
    todo.push(...n.children);
  }
  return true;
}
