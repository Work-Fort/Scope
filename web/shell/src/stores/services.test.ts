import { describe, expect, it, vi } from 'vitest';
import { handleShellWsMessage, services, subscribeServices } from './services';
import { addNotification, notifications, unreadCount } from './notifications';

const notif = (id: number) => ({
  id,
  service: 'sharkfin',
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
