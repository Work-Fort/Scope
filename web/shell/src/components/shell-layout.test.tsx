import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';

const swipe = vi.hoisted(() => ({ attach: vi.fn(), detach: vi.fn() }));

vi.mock('@voidable/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@voidable/ui')>()),
  attachSwipeDismiss: swipe.attach,
}));

import { renderAtRoute } from '../test-router';
import ShellLayout, { type SidebarMount } from './shell-layout';
import { ANDROID_BACK_EVENT } from '../lib/mobile-back';
import { applyHandedness, closeSidebar, sidebarOpen, toggleSidebar } from '../stores/theme';

const sidebar: SidebarMount = { mount: () => {}, unmount: () => {} };

function stubViewport(mobile: boolean) {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: mobile && query === '(max-width: 640px)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })),
  );
}

describe('ShellLayout mobile sidebar', () => {
  let dispose: (() => void) | undefined;
  const setBackInterceptEnabled = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))));
    swipe.attach.mockReset();
    swipe.detach.mockReset();
    swipe.attach.mockReturnValue(swipe.detach);
    setBackInterceptEnabled.mockReset();
    (window as { WorkFortAndroid?: unknown }).WorkFortAndroid = { setBackInterceptEnabled };
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    closeSidebar();
    flush();
    applyHandedness('right');
    document.body.innerHTML = '';
    delete (window as { WorkFortAndroid?: unknown }).WorkFortAndroid;
    vi.unstubAllGlobals();
  });

  const render = () => {
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute(
      '/forts/home/status',
      () => <ShellLayout sidebar={sidebar}>content</ShellLayout>,
      root,
    ));
    flush();
  };
  const swipeOptions = () => swipe.attach.mock.calls[0][1];

  it('on a phone: intercepts Back while the sidebar is open and Back closes it', () => {
    stubViewport(true);
    render();
    expect(setBackInterceptEnabled.mock.calls).toEqual([[false]]);

    toggleSidebar();
    flush();
    expect(setBackInterceptEnabled).toHaveBeenLastCalledWith(true);

    const back = vi.spyOn(window.history, 'back');
    window.dispatchEvent(new CustomEvent(ANDROID_BACK_EVENT));
    flush();
    expect(sidebarOpen()).toBe(false);
    expect(setBackInterceptEnabled).toHaveBeenLastCalledWith(false);
    expect(back).not.toHaveBeenCalled();
  });

  it('on a phone: swipe is attached to the sidebar and enabled only while open', () => {
    stubViewport(true);
    render();
    expect(swipe.attach).toHaveBeenCalledTimes(1);
    expect(swipe.attach.mock.calls[0][0]).toBe(document.querySelector('aside.shell-sidebar'));
    expect(swipeOptions().side()).toBe('left');
    applyHandedness('left');
    expect(swipeOptions().side()).toBe('right');

    expect(swipeOptions().enabled()).toBe(false);
    toggleSidebar();
    flush();
    expect(swipeOptions().enabled()).toBe(true);
    swipeOptions().onDismiss();
    flush();
    expect(sidebarOpen()).toBe(false);
    expect(swipeOptions().enabled()).toBe(false);
  });

  it('on a desktop: the docked sidebar never intercepts Back or swipes', () => {
    stubViewport(false);
    render();
    toggleSidebar();
    flush();
    expect(setBackInterceptEnabled.mock.calls).toEqual([[false]]);
    expect(swipeOptions().enabled()).toBe(false);
    window.dispatchEvent(new CustomEvent(ANDROID_BACK_EVENT));
    flush();
    expect(sidebarOpen()).toBe(true);
  });

  it('detaches the swipe and stops intercepting on unmount', () => {
    stubViewport(true);
    render();
    toggleSidebar();
    flush();
    dispose!();
    dispose = undefined;
    expect(swipe.detach).toHaveBeenCalled();
    expect(setBackInterceptEnabled).toHaveBeenLastCalledWith(false);
  });
});
