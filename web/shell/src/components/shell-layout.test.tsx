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
import { addBanner, isBannerDismissed, removeBanner } from '../stores/banners';
import { addNotification, criticalNotifications, notifications } from '../stores/notifications';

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

  it('a press on an alert over a dialog of the sidebar leaves the sidebar open', () => {
    stubViewport(true);
    render();
    toggleSidebar();
    flush();
    // While a dialog is open, Voidable has the toasts inside it.
    const aside = document.querySelector('aside.shell-sidebar')!;
    aside.insertAdjacentHTML('beforeend', `<void-dialog><void-toast-container><button>Dismiss</button></void-toast-container></void-dialog>
      <button>general</button>`);
    aside.querySelector<HTMLElement>('void-toast-container button')!.click();
    flush();
    expect(sidebarOpen()).toBe(true);
    aside.querySelector<HTMLElement>(':scope > button')!.click();
    flush();
    expect(sidebarOpen()).toBe(false);
  });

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

  it('closes when an interactive list row in it is pressed', async () => {
    stubViewport(true);
    render();
    const row = document.createElement('void-list-item');
    row.setAttribute('interactive', '');
    row.textContent = 'general';
    document.querySelector('aside.shell-sidebar')!.append(row);
    await vi.waitFor(() => expect(row.getAttribute('role')).toBe('button'));

    toggleSidebar();
    flush();
    row.click();
    flush();
    expect(sidebarOpen()).toBe(false);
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

describe('ShellLayout floating banners', () => {
  let dispose: (() => void) | undefined;

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))));
    stubViewport(false);
  });

  afterEach(() => {
    removeBanner('update:chat');
    removeBanner('disconnected:nexus');
    flush();
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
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

  it('renders banners as cards in the overlay stack, outside the layout grid rows', () => {
    render();
    const onAction = vi.fn();
    addBanner('update:chat', 'info', 'Update ready for Chat', 'Version 1.2.3 is available.', 'app', {
      label: 'Reload',
      onAction,
    });
    addBanner('disconnected:nexus', 'warning', 'Nexus is disconnected', undefined, 'system');
    flush();

    const stack = document.querySelector('.shell-layout > .shell-banners')!;
    const cards = stack.querySelectorAll('void-toast');
    expect(cards).toHaveLength(2);
    // System banners first; a headline-only banner has no title.
    expect(cards[0].getAttribute('color')).toBe('warning');
    expect(cards[0].querySelector('void-toast-title')).toBeNull();
    expect(cards[1].querySelector('void-toast-title')?.textContent).toBe('Update ready for Chat');
    expect(cards[1].querySelector('void-toast-description')?.textContent).toBe('Version 1.2.3 is available.');
    const buttons = (card: Element) =>
      [...card.querySelectorAll('void-toast-actions > void-button')].map((b) => [b.textContent, b.getAttribute('variant')]);
    expect(buttons(cards[0])).toEqual([['Dismiss', 'outline']]);
    expect(buttons(cards[1])).toEqual([['Dismiss', 'outline'], ['Reload', 'filled']]);
    // The part that only the gestures need isn't shown.
    expect(cards[1].querySelector('void-toast-close')!.hasAttribute('hidden')).toBe(true);
  });

  /** Right-clicks `el`; whether the browser's menu was suppressed. */
  const rightClick = (el: Element): boolean => {
    el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 2 }));
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, composed: true, button: 2 });
    el.dispatchEvent(menu);
    flush();
    return menu.defaultPrevented;
  };

  it('a right-click dismisses only the banner under it', () => {
    render();
    const onDismiss = vi.fn();
    addBanner('update:chat', 'info', 'Update ready for Chat', 'Version 1.2.3 is available.', 'app', undefined, onDismiss);
    addBanner('disconnected:nexus', 'warning', 'Nexus is disconnected', undefined, 'system');
    flush();

    expect(rightClick(document.querySelectorAll('.shell-banners void-toast-description')[1])).toBe(true);
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(isBannerDismissed('update:chat')).toBe(true);
    expect(isBannerDismissed('disconnected:nexus')).toBe(false);
    expect(document.querySelectorAll('.shell-banners void-toast')).toHaveLength(1);
  });

  it('a right-click on selected banner text keeps the banner and the browser menu', () => {
    render();
    addBanner('disconnected:nexus', 'warning', 'Nexus is disconnected', undefined, 'system');
    flush();
    const text = document.querySelector('.shell-banners void-toast-description')!;
    getSelection()!.selectAllChildren(text);
    expect(rightClick(text)).toBe(false);
    getSelection()!.removeAllRanges();
    expect(isBannerDismissed('disconnected:nexus')).toBe(false);
    expect(document.querySelectorAll('.shell-banners void-toast')).toHaveLength(1);
  });

  it.each(['a right-click', 'the Dismiss button'])('%s marks a critical alert read, once', (how) => {
    render();
    const id = how === 'a right-click' ? 9001 : 9002;
    addNotification({
      id,
      service: 'sharkfin',
      title: 'Approval needed',
      body: 'Expires soon',
      urgency: 'critical',
      read: false,
      created_at: '2026-12-27T10:00:00Z',
    });
    flush();
    const alert = document.querySelector(`[data-critical-alert="${id}"]`)!;
    if (how === 'a right-click') expect(rightClick(alert.querySelector('void-toast-description')!)).toBe(true);
    else alert.querySelector<HTMLElement>('.toast-dismiss')!.click();
    flush();

    expect(document.querySelector('[data-critical-alert]')).toBeNull();
    expect(criticalNotifications()).toEqual([]);
    expect(notifications().find((n) => n.id === id)?.read).toBe(true);
    const reads = vi.mocked(fetch).mock.calls.filter(([url]) => url === `/api/notifications/${id}/read`);
    expect(reads).toHaveLength(1);
  });
});
