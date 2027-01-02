import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyTextScale, textScale } from '../stores/theme';
import { savedSettings } from './saved-settings.fixture';
import { installPinchTextZoom } from './text-zoom';

const host = vi.hoisted(() => ({ desktop: false }));
vi.mock('./mobile', async (original) => ({
  ...(await original<typeof import('./mobile')>()),
  isDesktopApp: () => host.desktop,
}));

interface Finger {
  identifier: number;
  target: EventTarget;
  clientX: number;
  clientY: number;
}

const finger = (identifier: number, target: EventTarget, clientX: number): Finger => ({
  identifier,
  target,
  clientX,
  clientY: 0,
});

/** jsdom has no `Touch`, and its `TouchEvent` takes no touch lists. */
function fire(type: string, on: Element, changed: Finger, touches: Finger[], prevented = false): Event {
  const event = new Event(type, { bubbles: true, cancelable: true, composed: true });
  Object.assign(event, { touches, changedTouches: [changed] });
  if (prevented) event.preventDefault();
  on.dispatchEvent(event);
  return event;
}

/** What the window sees as the target of a touch on `el`: the outermost shadow host. */
function seenFromWindow(el: Element): Element {
  const root = el.getRootNode();
  return root instanceof ShadowRoot ? seenFromWindow(root.host) : el;
}

/** Spreads two fingers, lifts the second, and moves the one left. */
function pinch(first: Element, second: Element, prevented?: 'touchstart' | 'touchmove') {
  const a = (x: number) => finger(0, seenFromWindow(first), x);
  const b = (x: number) => finger(1, seenFromWindow(second), x);
  fire('touchstart', first, a(100), [a(100)]);
  fire('touchstart', second, b(200), [a(100), b(200)], prevented === 'touchstart');
  const move = fire('touchmove', second, b(230), [a(100), b(230)], prevented === 'touchmove');
  fire('touchend', second, b(230), [a(100)]);
  const residual = fire('touchmove', first, a(110), [a(110)]);
  fire('touchend', first, a(110), []);
  return { move, residual };
}

// jsdom's computed style has no `touch-action`.
const actions = new Map<Element, string>();

function box(touchAction: string, parent: Node = document.body): HTMLElement {
  const el = document.createElement('div');
  if (touchAction) actions.set(el, touchAction);
  parent.appendChild(el);
  return el;
}

function expectStepped(result: ReturnType<typeof pinch>): void {
  expect(textScale()).toBeCloseTo(1.05);
  expect(result.move.defaultPrevented).toBe(true);
  expect(result.residual.defaultPrevented).toBe(true);
}

function expectYielded(result: ReturnType<typeof pinch>): void {
  expect(textScale()).toBe(1);
  expect(result.move.defaultPrevented).toBe(false);
  expect(result.residual.defaultPrevented).toBe(false);
}

installPinchTextZoom();

beforeEach(() => {
  applyTextScale(1);
  vi.spyOn(window, 'getComputedStyle').mockImplementation(
    (el) =>
      ({
        getPropertyValue: (name: string) => (name === 'touch-action' ? (actions.get(el) ?? 'auto') : ''),
      }) as CSSStyleDeclaration,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  actions.clear();
  document.body.replaceChildren();
});

describe('pinch text zoom', () => {
  it.each(['auto', 'manipulation', 'pan-y pinch-zoom', 'pan-x pan-y pinch-zoom'])(
    'steps the text scale on touch-action: %s',
    (action) => {
      const el = box(action);
      expectStepped(pinch(el, el));
    },
  );

  const disabling = ['none', 'pan-x', 'pan-y', 'pan-left', 'pan-right', 'pan-up', 'pan-down', 'pan-x pan-y'];

  it.each(disabling)('yields when either finger starts on touch-action: %s', (action) => {
    const el = box(action);
    const plain = box('');
    expectYielded(pinch(el, el));
    expectYielded(pinch(el, plain));
    expectYielded(pinch(plain, el));
  });

  it.each(['none', 'pan-y'])('yields inside an ancestor with touch-action: %s', (action) => {
    const child = box('pan-y pinch-zoom', box('', box(action)));
    const plain = box('');
    expectYielded(pinch(child, plain));
    expectYielded(pinch(plain, child));
  });

  it('yields inside a shadow host with touch-action: none', () => {
    const host = box('none');
    const inner = box('', host.attachShadow({ mode: 'open' }));
    expectYielded(pinch(inner, inner));
  });

  it('yields when either finger starts on touch-action: none in a shadow tree', () => {
    const host = box('');
    const inner = box('', box('none', host.attachShadow({ mode: 'open' })));
    const plain = box('');
    expectYielded(pinch(inner, inner));
    expectYielded(pinch(inner, plain));
    expectYielded(pinch(plain, inner));
  });

  it('yields inside a slot whose shadow ancestor has touch-action: none', () => {
    const host = box('');
    const stage = box('none', host.attachShadow({ mode: 'open' }));
    stage.appendChild(document.createElement('slot'));
    const slotted = box('', host);
    const plain = box('');
    expectYielded(pinch(slotted, plain));
    expectYielded(pinch(plain, slotted));
  });

  it('yields a pinch whose touchstart is already defaultPrevented', () => {
    const el = box('');
    expectYielded(pinch(el, el, 'touchstart'));
  });

  it('yields a pinch whose touchmove is already defaultPrevented', () => {
    const el = box('');
    const { residual } = pinch(el, el, 'touchmove');
    expect(textScale()).toBe(1);
    expect(residual.defaultPrevented).toBe(false);
  });

  it('steps again on plain content after yielding', () => {
    const el = box('none');
    const plain = box('');
    expectYielded(pinch(el, el));
    expectStepped(pinch(plain, plain));
  });

  it('judges a finger by its own target when its touchstart never reached the window', () => {
    const el = box('none');
    el.addEventListener('touchstart', (e) => e.stopPropagation());
    const plain = box('');
    expectYielded(pinch(el, plain));
  });
});

describe('pinch on the top bar', () => {
  /** The bar as the shell renders it: its own `touch-action`, and a button with a shadow tree. */
  function topBar() {
    const bar = document.createElement('void-nav-bar');
    bar.className = 'shell-nav';
    actions.set(bar, 'pan-x pan-y');
    const button = document.createElement('void-button');
    const icon = box('', button.attachShadow({ mode: 'open' }));
    bar.append(button);
    document.body.append(bar);
    return { bar, button, icon };
  }

  /** Puts two fingers down `apart` px from each other and spreads them a little. */
  function press(first: Element, second: Element, apart: number) {
    const a = finger(0, seenFromWindow(first), 100);
    const b = (x: number) => finger(1, seenFromWindow(second), x);
    const one = fire('touchstart', first, a, [a]);
    const two = fire('touchstart', second, b(100 + apart), [a, b(100 + apart)]);
    const move = fire('touchmove', second, b(105 + apart), [a, b(105 + apart)]);
    const end = fire('touchend', second, b(105 + apart), [a]);
    fire('touchend', first, a, []);
    return { one, two, move, end };
  }

  it('steps the text scale on the bar and its buttons', () => {
    const { bar, button, icon } = topBar();
    for (const el of [bar, button, icon]) {
      applyTextScale(1);
      expectStepped(pinch(el, el));
    }
  });

  it('steps the text scale with one finger on the bar and one on the content', () => {
    const { icon } = topBar();
    const content = box('');
    expectStepped(pinch(icon, content));
    applyTextScale(1);
    expectStepped(pinch(content, icon));
  });

  it.each([5, 100])('prevents the browser zoom from the second finger on, %spx apart', (apart) => {
    const { bar, icon } = topBar();
    const content = box('');
    for (const [first, second] of [[bar, bar], [icon, icon], [icon, content], [content, icon]]) {
      const { one, two, move, end } = press(first, second, apart);
      expect(one.defaultPrevented).toBe(false);
      expect(two.defaultPrevented).toBe(true);
      expect(move.defaultPrevented).toBe(true);
      expect(end.defaultPrevented).toBe(false);
    }
    expect(textScale()).toBe(1);
  });

  it('leaves the text scale to a viewer that has the other finger', () => {
    const { bar } = topBar();
    pinch(bar, box('none'));
    expect(textScale()).toBe(1);
  });

  it('leaves the touchstart of a pinch on content alone', () => {
    topBar();
    for (const el of [box(''), box('none')]) expect(press(el, el, 100).two.defaultPrevented).toBe(false);
  });

  it('leaves single touches alone', () => {
    const { icon } = topBar();
    const at = (x: number) => finger(0, seenFromWindow(icon), x);
    for (const type of ['touchstart', 'touchmove']) {
      expect(fire(type, icon, at(100), [at(100)]).defaultPrevented).toBe(false);
    }
    expect(fire('touchend', icon, at(100), []).defaultPrevented).toBe(false);
  });

  it("prevents Safari's pinch events and ctrl+wheel there only", () => {
    const { icon } = topBar();
    const content = box('');
    const send = (el: Element, type: string, ctrlKey = false) => {
      const event = Object.assign(new Event(type, { bubbles: true, cancelable: true, composed: true }), { ctrlKey });
      el.dispatchEvent(event);
      return event.defaultPrevented;
    };
    for (const type of ['gesturestart', 'gesturechange']) {
      expect(send(icon, type)).toBe(true);
      expect(send(content, type)).toBe(false);
    }
    expect(send(icon, 'wheel', true)).toBe(true);
    expect(send(icon, 'wheel')).toBe(false);
    expect(send(content, 'wheel', true)).toBe(false);
  });
});

describe('ctrl+wheel in the desktop app', () => {
  const wheel = (el: Element, deltaY: number, init: WheelEventInit = {}) => {
    const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, composed: true, ctrlKey: true, deltaY, ...init });
    // jsdom drops the keys of a WheelEvent in some versions.
    if (event.ctrlKey !== (init.ctrlKey ?? true)) Object.defineProperty(event, 'ctrlKey', { value: init.ctrlKey ?? true });
    el.dispatchEvent(event);
    return event.defaultPrevented;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    host.desktop = true;
  });
  afterEach(() => {
    vi.runAllTimers();
    vi.useRealTimers();
    host.desktop = false;
  });

  it('steps the text size once for each notch, and never scrolls', () => {
    const el = box('');
    expect(wheel(el, -54)).toBe(true); // WebKitGTK
    expect(textScale()).toBeCloseTo(1.05);
    expect(wheel(el, -120)).toBe(true); // Chromium
    expect(textScale()).toBeCloseTo(1.1);
    wheel(el, 3, { deltaMode: WheelEvent.DOM_DELTA_LINE });
    expect(textScale()).toBeCloseTo(1.05);
    for (let i = 0; i < 40; i++) expect(wheel(el, 54)).toBe(true);
    expect(textScale()).toBeCloseTo(0.8);
    expect(wheel(el, 0, { deltaX: 54 })).toBe(true); // sideways
    expect(textScale()).toBeCloseTo(0.8);
  });

  it('adds up the small steps of a touchpad', () => {
    const el = box('');
    for (let i = 0; i < 4; i++) wheel(el, -10);
    expect(textScale()).toBe(1);
    wheel(el, -10);
    expect(textScale()).toBeCloseTo(1.05);
  });

  it('saves the size when the wheel rests', () => {
    const saved = () => savedSettings.getItem('wf-text-scale');
    wheel(box(''), -54);
    expect(saved()).toBeNull();
    vi.advanceTimersByTime(400);
    expect(saved()).toBe('1.05');
  });

  it('works on the top bar too', () => {
    const bar = box('');
    bar.className = 'shell-nav';
    expect(wheel(bar, -54)).toBe(true);
    expect(textScale()).toBeCloseTo(1.05);
  });

  it('leaves everything else alone', () => {
    expect(wheel(box(''), -54, { ctrlKey: false })).toBe(false);
    const own = box('');
    own.addEventListener('wheel', (e) => e.preventDefault());
    wheel(own, -54);
    host.desktop = false;
    expect(wheel(box(''), -54)).toBe(false);
    expect(textScale()).toBe(1);
  });
});
