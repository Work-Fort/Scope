import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createRoot } from 'solid-js';

const swipe = vi.hoisted(() => ({
  attach: vi.fn(),
  detach: vi.fn(),
}));

vi.mock('@voidable/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@voidable/ui')>()),
  attachSwipeDismiss: swipe.attach,
}));

import {
  ANDROID_BACK_EVENT,
  createShellBack,
  sidebarDismissSide,
  sidebarSwipe,
  watchMediaQuery,
  type OverlayStack,
} from './mobile-back';

class FakeOverlays implements OverlayStack {
  open = 0;
  listeners = new Set<(count: number) => void>();
  dismissTop = vi.fn(() => {
    if (this.open === 0) return false;
    this.set(this.open - 1);
    return true;
  });
  count = () => this.open;
  onChange = (listener: (count: number) => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  set(n: number) {
    this.open = n;
    for (const l of this.listeners) l(n);
  }
}

class FakeCloseWatcher {
  static instances: FakeCloseWatcher[] = [];
  onclose: ((e: Event) => void) | null = null;
  destroyed = false;
  constructor() {
    FakeCloseWatcher.instances.push(this);
  }
  destroy() {
    this.destroyed = true;
  }
  /** What the browser does on Back. */
  requestClose() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.onclose?.(new Event('close'));
  }
}

const live = () => FakeCloseWatcher.instances.filter((w) => !w.destroyed);

describe('createShellBack', () => {
  let overlays: FakeOverlays;
  let closeSidebar: Mock<() => void>;
  let setBackInterceptEnabled: Mock<(enabled: boolean) => void>;
  let historyBack: Mock<() => void>;
  let popstate: Mock<() => void>;

  beforeEach(() => {
    overlays = new FakeOverlays();
    closeSidebar = vi.fn();
    setBackInterceptEnabled = vi.fn();
    FakeCloseWatcher.instances = [];
    historyBack = vi.spyOn(window.history, 'back').mockImplementation(() => {});
    popstate = vi.fn();
    window.addEventListener('popstate', popstate);
  });

  afterEach(() => {
    window.removeEventListener('popstate', popstate);
    delete (window as { WorkFortAndroid?: unknown }).WorkFortAndroid;
    delete (window as { CloseWatcher?: unknown }).CloseWatcher;
    vi.restoreAllMocks();
  });

  const withBridge = () => {
    (window as { WorkFortAndroid?: unknown }).WorkFortAndroid = { setBackInterceptEnabled };
  };
  const pressAndroidBack = () => window.dispatchEvent(new CustomEvent(ANDROID_BACK_EVENT));

  describe('Android intercept sync', () => {
    it('turns interception on while an overlay is open and off when it closes', () => {
      withBridge();
      const back = createShellBack({ closeSidebar, overlays });
      // Always reported once, so a reload never leaves Android intercepting.
      expect(setBackInterceptEnabled.mock.calls).toEqual([[false]]);

      overlays.set(1);
      overlays.set(2);
      overlays.set(1);
      overlays.set(0);
      expect(setBackInterceptEnabled.mock.calls).toEqual([[false], [true], [false]]);
      back.dispose();
    });

    it('turns interception on while the mobile sidebar is open', () => {
      withBridge();
      const back = createShellBack({ closeSidebar, overlays });
      back.setSidebarOpen(true);
      overlays.set(1);
      overlays.set(0);
      back.setSidebarOpen(false);
      expect(setBackInterceptEnabled.mock.calls).toEqual([[false], [true], [false]]);
      back.dispose();
    });

    it('starts on when an overlay is already open', () => {
      withBridge();
      overlays.open = 1;
      const back = createShellBack({ closeSidebar, overlays });
      expect(setBackInterceptEnabled.mock.calls).toEqual([[true]]);
      back.dispose();
      expect(setBackInterceptEnabled.mock.calls).toEqual([[true], [false]]);
    });

    it('works without the bridge (web)', () => {
      const back = createShellBack({ closeSidebar, overlays });
      overlays.set(1);
      back.setSidebarOpen(true);
      expect(() => back.dispose()).not.toThrow();
    });
  });

  describe('workfort:android-back', () => {
    it('dismisses the topmost overlay before the sidebar', () => {
      withBridge();
      const back = createShellBack({ closeSidebar, overlays });
      back.setSidebarOpen(true);
      overlays.set(2);

      pressAndroidBack();
      expect(overlays.dismissTop).toHaveBeenCalledTimes(1);
      expect(closeSidebar).not.toHaveBeenCalled();

      pressAndroidBack();
      expect(overlays.dismissTop).toHaveBeenCalledTimes(2);
      expect(closeSidebar).not.toHaveBeenCalled();

      pressAndroidBack();
      expect(overlays.dismissTop).toHaveBeenCalledTimes(2);
      expect(closeSidebar).toHaveBeenCalledTimes(1);

      expect(historyBack).not.toHaveBeenCalled();
      expect(popstate).not.toHaveBeenCalled();
      back.dispose();
    });

    it('does nothing (and never navigates) when nothing is open', () => {
      const back = createShellBack({ closeSidebar, overlays });
      pressAndroidBack();
      expect(back.handleBack()).toBe(false);
      expect(overlays.dismissTop).not.toHaveBeenCalled();
      expect(closeSidebar).not.toHaveBeenCalled();
      expect(historyBack).not.toHaveBeenCalled();
      expect(popstate).not.toHaveBeenCalled();
      back.dispose();
    });

    it('stops listening once disposed', () => {
      const back = createShellBack({ closeSidebar, overlays });
      back.setSidebarOpen(true);
      back.dispose();
      overlays.open = 1;
      pressAndroidBack();
      expect(overlays.dismissTop).not.toHaveBeenCalled();
      expect(closeSidebar).not.toHaveBeenCalled();
    });
  });

  describe('CloseWatcher (mobile browsers)', () => {
    beforeEach(() => {
      (window as { CloseWatcher?: unknown }).CloseWatcher = FakeCloseWatcher;
    });

    it('closes the sidebar on Back', () => {
      const back = createShellBack({ closeSidebar, overlays });
      expect(live()).toHaveLength(0);
      back.setSidebarOpen(true);
      expect(live()).toHaveLength(1);

      live()[0].requestClose();
      expect(closeSidebar).toHaveBeenCalledTimes(1);
      back.setSidebarOpen(false);
      expect(live()).toHaveLength(0);
      expect(FakeCloseWatcher.instances).toHaveLength(1);
      back.dispose();
    });

    it('is destroyed when the sidebar closes some other way', () => {
      const back = createShellBack({ closeSidebar, overlays });
      back.setSidebarOpen(true);
      const watcher = live()[0];
      back.setSidebarOpen(false);
      expect(watcher.destroyed).toBe(true);
      expect(watcher.onclose).toBeNull();
      expect(closeSidebar).not.toHaveBeenCalled();

      // Reopening creates a fresh watcher; no leak.
      back.setSidebarOpen(true);
      expect(live()).toHaveLength(1);
      expect(live()[0]).not.toBe(watcher);
      back.dispose();
      expect(live()).toHaveLength(0);
    });

    it('is skipped under the native Android bridge', () => {
      withBridge();
      const back = createShellBack({ closeSidebar, overlays });
      back.setSidebarOpen(true);
      expect(FakeCloseWatcher.instances).toHaveLength(0);
      back.dispose();
    });

    it('is skipped where CloseWatcher does not exist', () => {
      delete (window as { CloseWatcher?: unknown }).CloseWatcher;
      const back = createShellBack({ closeSidebar, overlays });
      expect(() => back.setSidebarOpen(true)).not.toThrow();
      back.dispose();
    });
  });
});

describe('sidebar swipe', () => {
  beforeEach(() => {
    swipe.attach.mockReset();
    swipe.detach.mockReset();
    swipe.attach.mockReturnValue(swipe.detach);
  });

  it('maps handedness to the docked edge', () => {
    // Right-handed: sidebar on the left, swiped left to close.
    expect(sidebarDismissSide('right')).toBe('left');
    expect(sidebarDismissSide('left')).toBe('right');
  });

  it('attaches with live side and enabled, and detaches with the scope', () => {
    let hand: 'left' | 'right' = 'right';
    let enabled = false;
    const onDismiss = vi.fn();
    const el = document.createElement('aside');

    const dispose = createRoot((dispose) => {
      sidebarSwipe({ handedness: () => hand, enabled: () => enabled, onDismiss })(el);
      return dispose;
    });

    expect(swipe.attach).toHaveBeenCalledTimes(1);
    const [target, opts] = swipe.attach.mock.calls[0];
    expect(target).toBe(el);
    expect(typeof opts.side).toBe('function');
    expect(opts.side()).toBe('left');
    hand = 'left';
    expect(opts.side()).toBe('right');
    expect(opts.enabled()).toBe(false);
    enabled = true;
    expect(opts.enabled()).toBe(true);
    opts.onDismiss();
    expect(onDismiss).toHaveBeenCalledTimes(1);

    expect(swipe.detach).not.toHaveBeenCalled();
    dispose();
    expect(swipe.detach).toHaveBeenCalledTimes(1);
  });
});

describe('watchMediaQuery', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reports matches and changes, and unsubscribes', () => {
    let listener: ((e: { matches: boolean }) => void) | undefined;
    const mql = {
      matches: true,
      addEventListener: vi.fn((_: string, l: typeof listener) => (listener = l)),
      removeEventListener: vi.fn(),
    };
    const win = { matchMedia: vi.fn(() => mql) } as unknown as Window;
    const onChange = vi.fn();
    const watch = watchMediaQuery('(max-width: 640px)', onChange, win);
    expect(watch.matches).toBe(true);
    listener!({ matches: false });
    expect(onChange).toHaveBeenCalledWith(false);
    watch.dispose();
    expect(mql.removeEventListener).toHaveBeenCalledWith('change', listener);
  });

  it('treats a missing matchMedia as desktop', () => {
    const watch = watchMediaQuery('(max-width: 640px)', vi.fn(), {} as Window);
    expect(watch.matches).toBe(false);
  });
});
