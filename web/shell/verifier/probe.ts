// SPDX-License-Identifier: Apache-2.0
/**
 * Measures the page from an isolated JavaScript world. It shares the document with
 * the app but no variable, prototype or function, so an app that replaces
 * `getBoundingClientRect` or `getComputedStyle` changes nothing here.
 */
import type { CDPSession, Page } from '@playwright/test';
import type { MeasuredText } from './contrast.ts';
import type { Rect } from './png.ts';

const CONTENT = 'main.shell-content';

/** Runs `fn`, which can use nothing from around it, in the isolated world of the page as it is now. */
async function isolated<A, R>(cdp: CDPSession, fn: (arg: A) => R, arg: A): Promise<R> {
  const { frameTree } = await cdp.send('Page.getFrameTree');
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id,
    worldName: 'scope-mfe-verifier',
  });
  const { result, exceptionDetails } = await cdp.send('Runtime.callFunctionOn', {
    functionDeclaration: fn.toString(),
    executionContextId,
    arguments: [{ value: arg }],
    returnByValue: true,
  });
  if (exceptionDetails) throw new Error(`probe: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
  return result.value as R;
}

export interface ContentState {
  path: string;
  theme: string | null;
  /** The shell shows its message that the app can't be shown. */
  unavailable: string | null;
  /** The place of the app's content in the page, if it has any size. */
  rect: { x: number; y: number; width: number; height: number } | null;
  elements: number;
  loading: boolean;
  home: boolean;
  /** Elements outside the shell's own root, such as dialogs that an app put in the body. */
  outside: string[];
}

export interface FocusState {
  focusable: number;
  /** The focus is on something of the app. */
  inside: boolean;
  element: string;
  /** Where the page and all boxes around and in the app are scrolled to. */
  scroll: string;
  /** What of the app has the focus, also inside open shadow roots. */
  control: { key: number; selector: string; name: string; rect: Rect; visible: boolean } | null;
}

export class Probe {
  private readonly cdp: CDPSession;

  constructor(cdp: CDPSession) {
    this.cdp = cdp;
  }

  static async of(page: Page): Promise<Probe> {
    return new Probe(await page.context().newCDPSession(page));
  }

  content(): Promise<ContentState> {
    return isolated(
      this.cdp,
      (selector) => {
        const main = document.querySelector(selector);
        const home = main?.querySelector('[data-verifier-home]') ?? null;
        const failed = main?.querySelector('.shell-unavailable, void-error-fallback');
        const box = main?.getBoundingClientRect();
        const all = main ? [...main.querySelectorAll('*')] : [];
        const shown = all.some((e) => {
          const r = e.getBoundingClientRect();
          return r.width > 1 && r.height > 1;
        });
        const name = (e: Element) => `${e.localName}${e.id ? `#${e.id}` : ''}${e.classList[0] ? `.${e.classList[0]}` : ''}`;
        return {
          path: location.pathname,
          theme: document.documentElement.getAttribute('data-theme'),
          unavailable: failed ? (failed.getAttribute('heading') ?? failed.textContent ?? '').slice(0, 200) : null,
          rect:
            box && shown && box.width > 0 && box.height > 0
              ? { x: box.x, y: box.y, width: box.width, height: Math.min(box.height, innerHeight - box.y) }
              : null,
          elements: all.length,
          // The shell's own placeholder, while the module loads. Older shells have a bare skeleton.
          loading: main?.querySelector(':scope > [data-loading-view], :scope > void-skeleton') != null,
          home: home !== null,
          outside: [...document.body.children].filter((e) => e.id !== 'app' && !/^(script|style|link)$/.test(e.localName)).map(name),
        };
      },
      CONTENT,
    );
  }

  /** What is wider than the page, and the elements that make it so. */
  overflow(): Promise<{ viewport: number; page: number; content: number; contentBox: number; culprits: { selector: string; px: number }[] }> {
    return isolated(
      this.cdp,
      (selector) => {
        const main = document.querySelector(selector) as HTMLElement;
        const width = document.documentElement.clientWidth;
        const culprits: { selector: string; px: number }[] = [];
        const path = (e: Element): string => {
          const parts: string[] = [];
          for (let n: Element | null = e; n && n !== main && parts.length < 4; n = n.parentElement) {
            parts.unshift(`${n.localName}${n.id ? `#${CSS.escape(n.id)}` : n.classList[0] ? `.${CSS.escape(n.classList[0])}` : ''}`);
          }
          return parts.join(' > ');
        };
        // Content that scrolls or is cut off inside a box of the app doesn't widen the page.
        const walk = (e: Element) => {
          const style = getComputedStyle(e);
          if (style.display === 'none' || style.visibility === 'hidden') return;
          const r = e.getBoundingClientRect();
          const px = Math.max(r.right - width, -r.left);
          if (r.width > 0 && r.height > 0 && px > 1) culprits.push({ selector: path(e), px: Math.round(px) });
          if (style.display !== 'contents' && /auto|scroll|hidden|clip/.test(style.overflowX)) return;
          for (const child of [...(e.shadowRoot?.children ?? []), ...e.children]) walk(child);
        };
        for (const child of main.children) walk(child);
        culprits.sort((a, b) => b.px - a.px);
        return {
          viewport: width,
          page: document.documentElement.scrollWidth,
          content: main.scrollWidth,
          contentBox: main.clientWidth,
          culprits: culprits.slice(0, 5),
        };
      },
      CONTENT,
    );
  }

  /** Points of the shell's own elements at which something else is on top. */
  covered(selectors: string[]): Promise<{ selector: string; points: number; covered: number; by: string[] }[]> {
    return isolated(
      this.cdp,
      (list) =>
        list.map((selector) => {
          const target = document.querySelector(selector);
          const r = target?.getBoundingClientRect();
          const out = { selector, points: 0, covered: 0, by: [] as string[] };
          if (!target || !r || r.width < 1 || r.height < 1) return out;
          const inside = (e: Element | null): boolean => {
            for (let n: Node | null = e; n; n = n.parentNode ?? (n as ShadowRoot).host ?? null) if (n === target) return true;
            return false;
          };
          for (let i = 1; i < 8; i++) {
            for (let j = 1; j < 8; j++) {
              const x = r.left + (r.width * i) / 8;
              const y = r.top + (r.height * j) / 8;
              if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight) continue;
              out.points++;
              const top = document.elementFromPoint(x, y);
              if (inside(top)) continue;
              out.covered++;
              const name = top ? `${top.localName}${top.classList[0] ? `.${top.classList[0]}` : ''}` : 'nothing';
              if (!out.by.includes(name) && out.by.length < 5) out.by.push(name);
            }
          }
          return out;
        }),
      selectors,
    );
  }

  /**
   * How many elements of the app take the keyboard, and which one has the focus. With
   * `restore`, a `scroll` from before, it first takes the focus away and scrolls back to there.
   */
  focus(restore?: string): Promise<FocusState> {
    return isolated(
      this.cdp,
      ({ selector, restore }) => {
        // The isolated world stays as long as the document, so an element keeps its number.
        const world = globalThis as { verifierIds?: Map<Element, number>; verifierScrolls?: Map<string, Map<Element, [number, number]>> };
        const ids = (world.verifierIds ??= new Map());
        const scrolls = (world.verifierScrolls ??= new Map());
        const id = (e: Element) => ids.get(e) ?? ids.set(e, ids.size + 1).get(e)!;
        const main = document.querySelector(selector)!;
        const up = (e: Element): Element | null => e.assignedSlot ?? e.parentElement ?? ((e.getRootNode() as ShadowRoot).host ?? null);
        const deepest = () => {
          let e = document.activeElement;
          while (e?.shadowRoot?.activeElement) e = e.shadowRoot.activeElement;
          return e;
        };
        let focusable = 0;
        const scrolled = new Map<Element, [number, number]>();
        const look = (e: Element) => {
          if (e.scrollLeft !== 0 || e.scrollTop !== 0) scrolled.set(e, [e.scrollLeft, e.scrollTop]);
        };
        const walk = (root: Element | ShadowRoot) => {
          for (const e of root.querySelectorAll('*')) {
            if (e.shadowRoot) walk(e.shadowRoot);
            look(e);
            const takes = e.matches('a[href], button, input, select, textarea, summary, [tabindex], [contenteditable="true"]');
            const h = e as HTMLElement;
            if (takes && h.tabIndex >= 0 && !e.matches(':disabled') && h.checkVisibility({ visibilityProperty: true })) focusable++;
          }
        };
        const measure = () => {
          focusable = 0;
          scrolled.clear();
          for (let e: Element | null = main; e; e = up(e)) look(e);
          walk(main);
        };
        measure();
        const wanted = restore === undefined ? undefined : scrolls.get(restore);
        if (wanted) {
          (deepest() as HTMLElement | null)?.blur();
          for (const e of new Set([...scrolled.keys(), ...wanted.keys()])) {
            const [left, top] = wanted.get(e) ?? [0, 0];
            e.scrollTo({ left, top, behavior: 'instant' });
          }
          measure();
        }
        const scroll = [`${scrollX},${scrollY}`, ...[...scrolled].map(([e, at]) => `${id(e)}:${at.join(',')}`)].join(' ');
        scrolls.set(scroll, new Map(scrolled));

        const active = document.activeElement;
        const inside = active !== null && active !== main && main.contains(active);
        const control = inside ? (deepest() as HTMLElement) : null;
        const path = (e: Element): string => {
          let out = '';
          let parts = 0;
          for (let n: Element | null = e; n && n !== main && parts < 4; parts++) {
            const name = `${n.localName}${n.id ? `#${CSS.escape(n.id)}` : n.classList[0] ? `.${CSS.escape(n.classList[0])}` : ''}`;
            // A space goes into a shadow root, as in Playwright's selectors.
            out = out === '' ? name : `${name}${out.startsWith(' ') ? '' : ' > '}${out}`;
            if (!n.parentElement && n.getRootNode() instanceof ShadowRoot) out = ` ${out}`;
            n = n.parentElement ?? (n.getRootNode() as ShadowRoot).host ?? null;
          }
          return out.trim();
        };
        const box = control?.getBoundingClientRect();
        /** More than 1 px of the box is in the viewport and in every box around the element that scrolls or cuts off. */
        const shows = (e: Element, r: DOMRect): boolean => {
          let [left, top, right, bottom] = [Math.max(r.left, 0), Math.max(r.top, 0), Math.min(r.right, innerWidth), Math.min(r.bottom, innerHeight)];
          let { position } = getComputedStyle(e);
          for (let n = up(e); n; n = up(n)) {
            // What the page's own two boxes cut off is the viewport's edge.
            if (n === document.body || n === document.documentElement || !(n instanceof HTMLElement)) continue;
            const s = getComputedStyle(n);
            if (s.display === 'contents' || s.display === 'inline') continue;
            // A positioned element isn't cut off by the boxes between it and the one it is placed in.
            const holds = [s.transform, s.translate, s.rotate, s.scale, s.perspective, s.filter, s.backdropFilter].some((v) => v && v !== 'none') ||
              /paint|layout|strict|content/.test(s.contain);
            if (!holds && (position === 'fixed' || (position === 'absolute' && s.position === 'static'))) continue;
            position = s.position;
            const b = n.getBoundingClientRect();
            const cuts = /auto|scroll|hidden|clip/;
            if (cuts.test(s.overflowX)) {
              left = Math.max(left, b.left + n.clientLeft);
              right = Math.min(right, b.left + n.clientLeft + n.clientWidth);
            }
            if (cuts.test(s.overflowY)) {
              top = Math.max(top, b.top + n.clientTop);
              bottom = Math.min(bottom, b.top + n.clientTop + n.clientHeight);
            }
          }
          return right - left > 1 && bottom - top > 1;
        };
        return {
          focusable,
          inside,
          element: active ? `${active.localName}${active.classList[0] ? `.${active.classList[0]}` : ''}` : '',
          scroll,
          control:
            control && box
              ? {
                  key: id(control),
                  selector: path(control),
                  name: (control.getAttribute('aria-label') ?? control.innerText ?? '').trim().replace(/\s+/g, ' ').slice(0, 60),
                  rect: { x: box.x, y: box.y, width: box.width, height: box.height },
                  // A native control of 1 px or without opacity stands for one that is drawn elsewhere.
                  visible: shows(control, box) && control.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
                }
              : null,
        };
      },
      { selector: CONTENT, restore },
    );
  }

  /**
   * The contrast of the app's texts with the plain colour behind them. `texts` can't be
   * read, and `faint` has less than 4.5:1, once for each look. Disabled controls don't count.
   */
  contrast(): Promise<{ checked: number; texts: { text: string; selector: string; contrast: number }[]; faint: MeasuredText[] }> {
    return isolated(
      this.cdp,
      (selector) => {
        const context = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true })!;
        const cache = new Map<string, number[]>();
        const rgba = (colour: string): number[] => {
          let v = cache.get(colour);
          if (!v) {
            context.clearRect(0, 0, 1, 1);
            context.fillStyle = colour;
            context.fillRect(0, 0, 1, 1);
            v = [...context.getImageData(0, 0, 1, 1).data];
            cache.set(colour, v);
          }
          return v;
        };
        const luminance = (c: number[]) => {
          const [r, g, b] = c.slice(0, 3).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        const up = (e: Element): Element | null => e.assignedSlot ?? e.parentElement ?? ((e.getRootNode() as ShadowRoot).host ?? null);
        const out = { checked: 0, texts: [] as { text: string; selector: string; contrast: number }[], faint: [] as MeasuredText[] };
        const looks = new Set<string>();
        const disabled = (e: Element) => {
          for (let n: Element | null = e; n; n = up(n)) if (n.matches(':disabled, [disabled], [aria-disabled="true"]')) return true;
          return false;
        };
        const check = (e: Element, text: string) => {
          const style = getComputedStyle(e);
          const ink = rgba(style.color);
          if (ink[3]! < 250 || !(e as HTMLElement).checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
          let back: number[] | undefined;
          for (let n: Element | null = e; n; n = up(n)) {
            const s = getComputedStyle(n);
            // A picture, a gradient or a half-transparent layer: no single colour to compare with.
            if (s.backgroundImage !== 'none' || Number(s.opacity) < 1) return;
            const c = rgba(s.backgroundColor);
            if (c[3]! >= 250) {
              back = c;
              break;
            }
            if (c[3]! > 0) return;
          }
          if (!back || disabled(e)) return;
          out.checked++;
          const [a, b] = [luminance(ink), luminance(back)];
          const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
          const selector = `${e.localName}${e.classList[0] ? `.${e.classList[0]}` : ''}`;
          if (contrast < 1.5) {
            if (out.texts.length < 10) out.texts.push({ text: text.slice(0, 60), selector, contrast: Math.round(contrast * 100) / 100 });
          } else if (contrast < 4.5 && out.faint.length < 200) {
            const fontSize = parseFloat(style.fontSize);
            const look = [selector, contrast, fontSize, style.fontWeight].join();
            // The rows of a list say it only once.
            if (looks.has(look)) return;
            looks.add(look);
            out.faint.push({ text: text.slice(0, 60), selector, contrast, fontSize, fontWeight: style.fontWeight });
          }
        };
        const walk = (root: Element | ShadowRoot) => {
          for (const e of root.querySelectorAll('*')) {
            if (e.shadowRoot) walk(e.shadowRoot);
            const text = [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.nodeValue ?? '').join(' ').trim();
            if (text) check(e, text);
          }
        };
        walk(document.querySelector(selector)!);
        return out;
      },
      CONTENT,
    );
  }

  /** Style sheets with the tokens of `@voidable/theme`, by their address ('' for a sheet in the page). */
  themeSheets(): Promise<string[]> {
    return isolated(
      this.cdp,
      () => {
        const holds = (rules: CSSRuleList): boolean =>
          [...rules].some((rule) => {
            const r = rule as CSSStyleRule & CSSImportRule;
            if (r.style?.getPropertyValue?.('--void-stone-50')) return true;
            if (r.styleSheet) return holds(r.styleSheet.cssRules);
            return r.cssRules ? holds(r.cssRules) : false;
          });
        return [...document.styleSheets, ...document.adoptedStyleSheets].filter((s) => holds(s.cssRules)).map((s) => s.href ?? '');
      },
      null,
    );
  }
}
