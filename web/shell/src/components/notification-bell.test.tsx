import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderAtRoute } from '../test-router';
import NotificationBell from './notification-bell';
import {
  addNotification,
  notificationPanelOpen,
  notifications,
  openNotificationPanel,
} from '../stores/notifications';
import { clearPendingDeepLink } from '../lib/deep-link';

function mount(path: string) {
  const root = document.createElement('div');
  document.body.appendChild(root);
  const { history, dispose } = renderAtRoute(path, NotificationBell, root);
  return { root, history, dispose: () => { dispose(); root.remove(); } };
}

describe('NotificationBell', () => {
  afterEach(() => clearPendingDeepLink());

  it('opens the referenced Sharkfin message on click', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response('{}')));
    vi.stubGlobal('fetch', fetchMock);
    addNotification({
      id: 2,
      service: 'sharkfin',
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
      service: 'sharkfin',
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
