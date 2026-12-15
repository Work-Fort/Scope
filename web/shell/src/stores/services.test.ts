import { describe, expect, it } from 'vitest';
import { handleShellWsMessage } from './services';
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
});
