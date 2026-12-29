import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  fetchServices: vi.fn<(fort: string) => Promise<unknown>>(() => new Promise(() => {})),
}));

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  fetchServices: api.fetchServices,
  fetchFortTheme: vi.fn(() => Promise.resolve(null)),
}));
vi.mock('./notifications', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./notifications')>()),
  fetchNotifications: vi.fn(() => Promise.resolve()),
}));
// No shell WebSocket in tests.
vi.mock('../lib/mobile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mobile')>()),
  isAndroid: () => true,
}));

import { notificationRoute } from '../lib/deep-link';
import { banners, dismissBanner, isBannerDismissed } from './banners';
import {
  handleShellWsMessage,
  refreshServices,
  services,
  startPolling,
  stopPolling,
  subscribeServices,
} from './services';
import { addNotification, notifications, unreadCount } from './notifications';
import { dismissToast, toasts } from './toasts';

const notif = (id: number) => ({
  id,
  service: 'alpha',
  title: `#ops ${id}`,
  urgency: 'passive' as const,
  read: false,
  created_at: '2026-12-14T00:00:00Z',
});

describe('handleShellWsMessage', () => {
  it('applies notification and notifications_read frames to the bell store', () => {
    handleShellWsMessage('home', { type: 'notification', data: notif(1) });
    handleShellWsMessage('home', { type: 'notification', data: notif(2) });
    addNotification(notif(3));
    expect(unreadCount()).toBe(3);

    handleShellWsMessage('home', {
      type: 'notifications_read',
      data: { read_ids: [1, 2] },
    });
    expect(unreadCount()).toBe(1);
    expect(notifications().map((n) => [n.id, n.read])).toEqual([
      [3, false],
      [2, true],
      [1, true],
    ]);

    // A repeated push (e.g. after a local click) does not double-decrement.
    handleShellWsMessage('home', {
      type: 'notifications_read',
      data: { read_ids: [2] },
    });
    expect(unreadCount()).toBe(1);
  });

  it('out-of-order read and notification frames keep the badge correct', () => {
    const base = unreadCount();
    // Read push for 11 arrives before its notification frame.
    handleShellWsMessage('home', { type: 'notifications_read', data: { read_ids: [11] } });
    handleShellWsMessage('home', { type: 'notification', data: notif(10) });
    handleShellWsMessage('home', { type: 'notification', data: notif(11) });
    expect(unreadCount()).toBe(base + 1);
    expect(notifications().find((n) => n.id === 11)?.read).toBe(true);
    // A read push for 10 does not wipe a newer unread notification 12.
    handleShellWsMessage('home', { type: 'notification', data: notif(12) });
    handleShellWsMessage('home', { type: 'notifications_read', data: { read_ids: [10] } });
    expect(unreadCount()).toBe(base + 1);
    expect(notifications().find((n) => n.id === 12)?.read).toBe(false);
  });

  it('gives notification links the routes of the discovered services', () => {
    const data = [{ name: 'alpha', label: 'Alpha', route: '/alpha-app', connected: true, ui: true }];
    handleShellWsMessage('home', { type: 'services_changed', data });
    expect(notificationRoute({ service: 'alpha' })).toBe('/alpha-app');
    handleShellWsMessage('home', { type: 'services_changed', data: [] });
    expect(notificationRoute({ service: 'alpha' })).toBeNull();
  });

  it('decodes services_changed entries as workfort.pylon.v1.ServiceEntry ProtoJSON', () => {
    handleShellWsMessage('home', {
      type: 'services_changed',
      data: [
        // ProtoJSON omits defaults; legacy peers send nulls.
        { name: 'hive', label: 'Hive', base_url: 'http://hive', connected: true, ws_paths: null },
        { name: 'broken', ui: 'yes' },
      ],
    });
    expect(services()).toEqual([
      {
        name: 'hive',
        label: 'Hive',
        route: '',
        base_url: 'http://hive',
        ui: false,
        connected: true,
        setup_mode: false,
        admin_only: false,
        display: 'nav',
        ws_paths: [],
        enabled: true,
      },
    ]);
  });
});

describe('subscribeServices', () => {
  it('fires on service list updates until unsubscribed', () => {
    const cb = vi.fn();
    const off = subscribeServices(cb);
    handleShellWsMessage('home', { type: 'services_changed', data: [] });
    expect(cb).toHaveBeenCalled();
    const count = cb.mock.calls.length;
    off();
    handleShellWsMessage('home', { type: 'services_changed', data: [] });
    expect(cb).toHaveBeenCalledTimes(count);
  });

  it('keeps notifying other listeners when one throws', () => {
    const bad = vi.fn(() => {
      throw new Error('boom');
    });
    const good = vi.fn();
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const offs = [subscribeServices(bad), subscribeServices(good)];
    handleShellWsMessage('home', { type: 'services_changed', data: [] });
    expect(good).toHaveBeenCalled();
    offs.forEach((off) => off());
    spy.mockRestore();
  });
});

describe('disconnect notices', () => {
  const svc = (name: string, connected: boolean) => ({
    name,
    label: name[0].toUpperCase() + name.slice(1),
    base_url: `http://${name}`,
    connected,
  });
  const push = (fort: string, ...data: unknown[]) =>
    handleShellWsMessage(fort, { type: 'services_changed', data });
  const messages = (variant: string) =>
    toasts().filter((t) => t.variant === variant).map((t) => t.message);
  const bannerKeys = () => banners().map((b) => b.key).filter((k) => k.startsWith('disconnected:'));
  const expectNoNotice = () => {
    expect(messages('error')).toEqual([]);
    expect(bannerKeys()).toEqual([]);
  };

  const reset = () => {
    stopPolling();
    for (const t of toasts()) dismissToast(t.id);
  };
  beforeEach(reset);
  afterEach(reset);

  it('shows one notice through repeated flaps and polls, and none after recovery', () => {
    push('fort-a', svc('allot', true));
    for (let i = 1; i <= 2; i++) {
      for (let poll = 0; poll < 3; poll++) {
        push('fort-a', svc('allot', false));
        expect(messages('error')).toEqual(['Allot disconnected']);
        expect(bannerKeys()).toEqual(['disconnected:fort-a:allot']);
      }
      push('fort-a', svc('allot', true));
      expectNoNotice();
      expect(messages('success')).toEqual(Array(i).fill('Allot reconnected'));
    }
  });

  it('shows the notice again on a new outage after the user dismissed the last one', () => {
    push('fort-a', svc('allot', true));
    push('fort-a', svc('allot', false));
    dismissToast(toasts()[0].id);
    dismissBanner('disconnected:fort-a:allot');
    push('fort-a', svc('allot', false));
    expectNoNotice();

    push('fort-a', svc('allot', true));
    expect(isBannerDismissed('disconnected:fort-a:allot')).toBe(false);
    push('fort-a', svc('allot', false));
    expect(messages('error')).toEqual(['Allot disconnected']);
    expect(bannerKeys()).toEqual(['disconnected:fort-a:allot']);
  });

  it('clears the notice of a service that left the catalog, and only that one', () => {
    push('fort-a', svc('allot', true), svc('hive', true));
    push('fort-a', svc('allot', false), svc('hive', false));
    expect(bannerKeys()).toHaveLength(2);
    push('fort-a', svc('hive', false));
    expect(messages('error')).toEqual(['Hive disconnected']);
    expect(bannerKeys()).toEqual(['disconnected:fort-a:hive']);

    // Back in the catalog, it starts from an unknown state.
    push('fort-a', svc('allot', true), svc('hive', false));
    expect(messages('success')).toEqual([]);
  });

  it('clears the notices on a fort switch and when polling stops', () => {
    startPolling('fort-a');
    push('fort-a', svc('allot', true));
    push('fort-a', svc('allot', false));
    // The same fort again (e.g. after sign-in) keeps them.
    startPolling('fort-a');
    expect(bannerKeys()).toEqual(['disconnected:fort-a:allot']);

    startPolling('fort-b');
    expectNoNotice();

    push('fort-b', svc('allot', true));
    push('fort-b', svc('allot', false));
    expect(bannerKeys()).toEqual(['disconnected:fort-b:allot']);
    stopPolling();
    expectNoNotice();

    // Nothing is remembered: no transition from before the stop.
    push('fort-b', svc('allot', true));
    expect(messages('success')).toEqual([]);
  });

  it('keeps two forts with the same service name apart', () => {
    push('fort-a', svc('allot', true));
    // A first sighting in another fort is no transition of the first.
    push('fort-b', svc('allot', false));
    expectNoNotice();
    push('fort-b', svc('allot', true));
    push('fort-a', svc('allot', false));
    push('fort-b', svc('allot', false));
    expect(messages('error')).toHaveLength(2);
    expect(bannerKeys()).toEqual(['disconnected:fort-a:allot', 'disconnected:fort-b:allot']);

    push('fort-b', svc('allot', true));
    expect(messages('error')).toHaveLength(1);
    expect(bannerKeys()).toEqual(['disconnected:fort-a:allot']);
    push('fort-b');
    expect(bannerKeys()).toEqual(['disconnected:fort-a:allot']);
    push('fort-a', svc('allot', true));
    expectNoNotice();
  });

  it('shares its state between polls and pushes of one fort', async () => {
    push('fort-a', svc('allot', true));
    api.fetchServices.mockResolvedValueOnce({ fort: 'fort-a', services: [svc('allot', false)], conflicts: [] });
    await refreshServices('fort-a');
    expect(messages('error')).toEqual(['Allot disconnected']);
    expect(bannerKeys()).toEqual(['disconnected:fort-a:allot']);
    expect(services()[0].connected).toBe(false);
    push('fort-a', svc('allot', true));
    expectNoNotice();
  });
});
