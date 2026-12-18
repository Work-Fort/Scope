import { onCleanup } from 'solid-js';
import {
  attachSwipeDismiss,
  dismissTopOverlay,
  onOverlayStackChange,
  openOverlayCount,
  type SwipeDismissSide,
} from '@voidable/ui';

/** Matches the `@media (max-width: 640px)` rules that turn the sidebar into an overlay (`global.css`). */
export const MOBILE_SIDEBAR_QUERY = '(max-width: 640px)';

/** Dispatched on `window` by `MainActivity` when Android Back is pressed while the shell intercepts it. */
export const ANDROID_BACK_EVENT = 'workfort:android-back';

/** The Voidable overlay stack of the document (all copies of the library share it). */
export interface OverlayStack {
  count(): number;
  dismissTop(): boolean;
  onChange(listener: (count: number) => void): () => void;
}

export const voidableOverlays: OverlayStack = {
  count: () => openOverlayCount(),
  dismissTop: () => dismissTopOverlay(),
  onChange: (listener) => onOverlayStackChange(listener),
};

interface CloseWatcherLike {
  onclose: ((event: Event) => void) | null;
  destroy(): void;
}

type CloseWatcherCtor = new () => CloseWatcherLike;

export interface ShellBackOptions {
  /** Closes the mobile sidebar (backdrop tap, swipe and Back all end here). */
  closeSidebar: () => void;
  overlays?: OverlayStack;
  win?: Window;
}

export interface ShellBack {
  /** Reports whether the sidebar is open as an overlay (open and on a phone-sized viewport). */
  setSidebarOpen(open: boolean): void;
  /** Handles one Back press; returns false when nothing was open (the caller may navigate). */
  handleBack(): boolean;
  dispose(): void;
}

/**
 * Back closes what is open on top of the page, topmost first, and never
 * navigates while something is: any Voidable overlay (shell menus, popovers,
 * dialogs, and those of service UIs), then the mobile channel sidebar.
 *
 * - Tauri Android: tells `MainActivity` whether to intercept Back
 *   (`WorkFortAndroid.setBackInterceptEnabled`) and handles the
 *   {@link ANDROID_BACK_EVENT} it then sends instead of `webView.goBack()`.
 * - Mobile browsers and installed web apps: a `CloseWatcher` closes the
 *   sidebar. Voidable already watches its own overlays, so the sidebar's is the
 *   only one here, and it is skipped under the Android bridge so one Back
 *   never closes two things.
 */
export function createShellBack(options: ShellBackOptions): ShellBack {
  const win = options.win ?? window;
  const overlays = options.overlays ?? voidableOverlays;
  const bridge = () => win.WorkFortAndroid;
  const hasNativeBack = () => typeof bridge()?.setBackInterceptEnabled === 'function';

  let sidebarOpen = false;
  let overlayCount = overlays.count();
  // Unknown at first, so the first sync always reports: a reload (Force
  // Refresh) while something was open must not leave Android intercepting.
  let intercepting: boolean | null = null;
  let watcher: CloseWatcherLike | null = null;
  let disposed = false;

  const syncIntercept = () => {
    const next = !disposed && (overlayCount > 0 || sidebarOpen);
    if (next === intercepting) return;
    intercepting = next;
    try {
      bridge()?.setBackInterceptEnabled?.(next);
    } catch {
      // The bridge may be gone while the page unloads.
    }
  };

  const dropWatcher = () => {
    const current = watcher;
    watcher = null;
    if (current) {
      current.onclose = null;
      current.destroy();
    }
  };

  const syncWatcher = () => {
    const Ctor = (win as unknown as { CloseWatcher?: CloseWatcherCtor }).CloseWatcher;
    const want = !disposed && sidebarOpen && typeof Ctor === 'function' && !hasNativeBack();
    if (!want) {
      dropWatcher();
      return;
    }
    if (watcher) return;
    try {
      const created = new Ctor!();
      created.onclose = () => {
        if (watcher !== created) return;
        watcher = null;
        options.closeSidebar();
      };
      watcher = created;
    } catch {
      watcher = null;
    }
  };

  const handleBack = (): boolean => {
    if (disposed) return false;
    if (overlays.count() > 0) {
      overlays.dismissTop();
      return true;
    }
    if (sidebarOpen) {
      options.closeSidebar();
      return true;
    }
    return false;
  };

  const onAndroidBack = (event: Event) => {
    event.preventDefault();
    handleBack();
  };

  const unsubscribe = overlays.onChange((count) => {
    overlayCount = count;
    syncIntercept();
  });
  win.addEventListener(ANDROID_BACK_EVENT, onAndroidBack);
  syncIntercept();

  return {
    setSidebarOpen(open: boolean) {
      if (disposed || open === sidebarOpen) return;
      sidebarOpen = open;
      syncIntercept();
      syncWatcher();
    },
    handleBack,
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      win.removeEventListener(ANDROID_BACK_EVENT, onAndroidBack);
      dropWatcher();
      syncIntercept();
    },
  };
}

/** Subscribes to a media query; returns the current match and an unsubscribe function. */
export function watchMediaQuery(
  query: string,
  onChange: (matches: boolean) => void,
  win: Window = window,
): { matches: boolean; dispose: () => void } {
  const mql = typeof win.matchMedia === 'function' ? win.matchMedia(query) : null;
  if (!mql) return { matches: false, dispose: () => {} };
  const listener = (e: MediaQueryListEvent) => onChange(e.matches);
  mql.addEventListener('change', listener);
  return { matches: mql.matches, dispose: () => mql.removeEventListener('change', listener) };
}

/**
 * The edge the mobile sidebar is swiped toward to close it: the edge it is
 * docked to. Right-handed puts it on the left (`shell-sidebar--left`).
 */
export function sidebarDismissSide(handedness: 'left' | 'right'): SwipeDismissSide {
  return handedness === 'right' ? 'left' : 'right';
}

/**
 * Ref factory: swipe-to-dismiss on the sidebar element. Call it while the
 * component renders; the gesture is removed with the owning scope.
 */
export function sidebarSwipe(options: {
  handedness: () => 'left' | 'right';
  enabled: () => boolean;
  onDismiss: () => void;
}): (el: HTMLElement) => void {
  let detach: (() => void) | undefined;
  onCleanup(() => {
    detach?.();
    detach = undefined;
  });
  return (el) => {
    detach?.();
    detach = attachSwipeDismiss(el, {
      side: () => sidebarDismissSide(options.handedness()),
      enabled: options.enabled,
      onDismiss: options.onDismiss,
    });
  };
}
