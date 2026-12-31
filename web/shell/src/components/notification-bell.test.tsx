import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { renderAtRoute } from '../test-router';
import NotificationBell from './notification-bell';
import {
  addNotification,
  notificationPanelOpen,
  notifications,
  notificationPrefs,
  openNotificationPanel,
  setBellFort,
  setNotificationsMuted,
} from '../stores/notifications';
import { onOpenSettingsRequest } from '../stores/settings-request';
import { clearPendingDeepLink } from '../lib/deep-link';

function mount(path: string) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const { history, dispose } = renderAtRoute(path, NotificationBell, root);
  return { root, history, dispose: () => { dispose(); root.remove(); } };
}

describe('NotificationBell', () => {
  afterEach(() => clearPendingDeepLink());

  it('opens the referenced message on click', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{}')));
    vi.stubGlobal('fetch', fetchMock);
    addNotification({
      id: 2,
      service: 'chat',
      title: '#ops: alice',
      urgency: 'passive',
      route: '/chat?channel=ops&message_id=99',
      read: false,
      created_at: '2026-12-14T00:00:00Z',
    });
    addNotification({
      id: 1,
      service: 'nexus',
      title: 'Job finished',
      urgency: 'passive',
      read: true,
      created_at: '2026-12-14T00:00:00Z',
    });
    openNotificationPanel();

    const seen: unknown[] = [];
    const listener = (ev: Event) => seen.push((ev as CustomEvent).detail);
    window.addEventListener('workfort:open-channel', listener);

    const { root, history, dispose } = mount('/forts/home/chat');
    try {
      const links = root.querySelectorAll('button.notification-item--link');
      const statics = root.querySelectorAll('.notification-item--static');
      expect(links).toHaveLength(1);
      expect(statics).toHaveLength(1);
      expect(statics[0].tagName).toBe('DIV');
      expect(statics[0].textContent).toContain('Job finished');

      (links[0] as HTMLButtonElement).click();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));

      // The jump is delivered by event; only the shallow channel is in the URL.
      expect(history.get()).toBe('/forts/home/chat?channel=ops');
      expect(seen).toEqual([{ channel: 'ops', messageId: '99' }]);
      expect(notificationPanelOpen()).toBe(false);
      // Clicking marks that one notification read.
      expect(notifications().find((n) => n.id === 2)?.read).toBe(true);
      expect(fetchMock).toHaveBeenCalledWith('/api/notifications/2/read', { method: 'POST' });
    } finally {
      window.removeEventListener('workfort:open-channel', listener);
      dispose();
      vi.unstubAllGlobals();
    }
  });

  it('clears a stale deep-link query when opening another message on chat', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))));
    addNotification({
      id: 3,
      service: 'chat',
      title: '#dev: bob',
      urgency: 'passive',
      route: '/chat?channel=dev&seq=7',
      read: false,
      created_at: '2026-12-14T00:00:00Z',
    });
    openNotificationPanel();

    const seen: unknown[] = [];
    const listener = (ev: Event) => seen.push((ev as CustomEvent).detail);
    window.addEventListener('workfort:open-channel', listener);

    const { root, history, dispose } = mount('/forts/home/chat?channel=ops&message_id=99');
    try {
      const link = [...root.querySelectorAll('button.notification-item--link')].find((b) =>
        b.textContent?.includes('#dev'),
      ) as HTMLButtonElement;
      link.click();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 0));

      expect(history.get()).toBe('/forts/home/chat?channel=dev');
      expect(seen).toEqual([{ channel: 'dev', messageId: null, seq: '7' }]);
    } finally {
      window.removeEventListener('workfort:open-channel', listener);
      dispose();
      vi.unstubAllGlobals();
    }
  });
});

describe('Notification panel actions', () => {
  let root: HTMLElement;
  let dispose: () => void;
  const fetchMock = vi.fn((_url: string, _init?: RequestInit) => Promise.resolve(new Response('{}')));
  const note = (id: number, extra: object = {}) => addNotification({
    id, service: 'chat', title: `n${id}`, urgency: 'active', route: `/chat?channel=ops&seq=${id}`,
    read: false, created_at: '2026-12-14T00:00:00Z', ...extra,
  });
  const press = (selector: string, type = 'void-click') => {
    root.querySelector(selector)!.dispatchEvent(new CustomEvent(type));
    flush();
  };
  const isRead = (id: number) => notifications().find((n) => n.id === id)!.read;

  beforeEach(() => {
    // Another fort's bell starts empty.
    setBellFort('first');
    setBellFort(`fort-${Math.random()}`);
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    note(11);
    note(12);
    note(13, { urgency: 'critical' });
    ({ root, dispose } = mount('/forts/home/chat'));
  });
  afterEach(() => {
    dispose();
    setNotificationsMuted(false);
    vi.unstubAllGlobals();
  });

  it('keeps notifications unread when the panel opens', () => {
    press('void-popover', 'void-open');
    expect(notificationPanelOpen()).toBe(true);
    expect(root.querySelectorAll('.notification-item--unread')).toHaveLength(3);
    expect(fetchMock).not.toHaveBeenCalled();
    press('void-popover', 'void-close');
    expect(notificationPanelOpen()).toBe(false);
  });

  it('dismisses one notification and leaves the others', () => {
    press('[data-notification="11"] .notification-item__dismiss');
    expect([11, 12, 13].map(isRead)).toEqual([true, false, false]);
    expect(root.querySelector('[data-notification="11"] .notification-item__dismiss')).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith('/api/notifications/11/read', { method: 'POST' });
  });

  it('marks all read except critical ones, and then has nothing left to offer', () => {
    press('[data-action="mark-all-read"]');
    expect([11, 12, 13].map(isRead)).toEqual([true, true, false]);
    expect(root.querySelector('[data-action="mark-all-read"]')).toBeNull();
  });

  it('opens the notification settings and mutes', () => {
    const tabs: string[] = [];
    const stop = onOpenSettingsRequest((tab) => tabs.push(tab));
    openNotificationPanel();
    press('[data-action="notification-settings"]');
    stop();
    expect(tabs).toEqual(['notifications']);
    expect(notificationPanelOpen()).toBe(false);
    root.querySelector('.notification-controls void-switch')!
      .dispatchEvent(new CustomEvent('void-change', { detail: { checked: true } }));
    flush();
    expect(notificationPrefs().muted).toBe(true);
    expect(root.querySelector('.notification-dropdown__header void-badge')?.textContent).toContain('Muted');
  });

  it('has bordered text buttons, named icon buttons and at most 4 controls in the header', () => {
    const buttons = [...root.querySelectorAll('.notification-dropdown void-button')];
    expect(buttons.length).toBeGreaterThan(3);
    for (const b of buttons) {
      if (b.textContent?.trim()) expect(b.getAttribute('variant')).toBe('outline');
      else expect(b.getAttribute('aria-label')).toBeTruthy();
    }
    expect(root.querySelectorAll('.notification-dropdown__header void-button').length).toBeLessThanOrEqual(4);
  });
});
