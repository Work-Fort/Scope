import { flush } from 'solid-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addNotification,
  applyNotificationsRead,
  fetchNotifications,
  markAllRead,
  markNotificationRead,
  setCriticalRepeatSeconds,
  setNotificationsMuted,
} from '../stores/notifications';
import { watchCriticalAlerts } from './critical-alerts';

let id = 100;
const arrive = (urgency: 'critical' | 'active' = 'critical') => {
  id += 1;
  addNotification({ id, service: 'sharkfin', title: `n${id}`, urgency, read: false, created_at: '' });
  flush();
  return id;
};
const read = (...read_ids: number[]) => {
  applyNotificationsRead({ read_ids });
  flush();
};

describe('watchCriticalAlerts', () => {
  const repeat = vi.fn();
  const cleared = vi.fn();
  let stop = () => {};

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(new Response('{}'))));
    repeat.mockClear();
    cleared.mockClear();
    setCriticalRepeatSeconds(30);
    stop = watchCriticalAlerts({ repeat, cleared });
    flush();
  });

  afterEach(() => {
    read(...Array.from({ length: id - 99 }, (_, i) => 100 + i));
    stop();
    setNotificationsMuted(false);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('repeats a critical notification every interval until it is read elsewhere', () => {
    const first = arrive();
    vi.advanceTimersByTime(29_000);
    expect(repeat).not.toHaveBeenCalled();
    vi.advanceTimersByTime(61_000);
    expect(repeat.mock.calls.map(([n]) => n.id)).toEqual([first, first, first]);
    read(first);
    expect(cleared.mock.lastCall![0].map((n: { id: number }) => n.id)).toEqual([first]);
    expect(cleared.mock.lastCall![1]).toBe(true);
    vi.advanceTimersByTime(300_000);
    expect(repeat).toHaveBeenCalledTimes(3);
  });

  it('is not postponed by other notifications, read updates or a reloaded list', async () => {
    const first = arrive();
    const row = { id: first, service: 'sharkfin', title: 'x', urgency: 'critical', read: false, created_at: '' };
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(Response.json({ notifications: [row], unread: 1, critical: [row] }))),
    );
    for (let i = 0; i < 3; i += 1) {
      vi.advanceTimersByTime(8_000);
      read(arrive('active'));
      await fetchNotifications();
      flush();
    }
    vi.advanceTimersByTime(6_000);
    expect(repeat.mock.calls.map(([n]) => n.id)).toEqual([first]);
  });

  it('goes on after "mark all read" and stops once dismissed', () => {
    const first = arrive();
    markAllRead();
    flush();
    vi.advanceTimersByTime(30_000);
    expect(repeat).toHaveBeenCalledTimes(1);
    markNotificationRead(first);
    flush();
    vi.advanceTimersByTime(60_000);
    expect(repeat).toHaveBeenCalledTimes(1);
  });

  it('follows the newest one and falls back to the older', () => {
    const first = arrive();
    const second = arrive();
    vi.advanceTimersByTime(30_000);
    read(second);
    expect(cleared.mock.lastCall![1]).toBe(false);
    vi.advanceTimersByTime(30_000);
    expect(repeat.mock.calls.map(([n]) => n.id)).toEqual([second, first]);
  });

  it('never repeats other notifications, when off, or while muted', () => {
    arrive('active');
    vi.advanceTimersByTime(60_000);
    arrive();
    setCriticalRepeatSeconds(0);
    flush();
    vi.advanceTimersByTime(600_000);
    expect(repeat).not.toHaveBeenCalled();
    setNotificationsMuted(true);
    setCriticalRepeatSeconds(30);
    flush();
    vi.advanceTimersByTime(60_000);
    expect(repeat).not.toHaveBeenCalled();
    setNotificationsMuted(false);
    vi.advanceTimersByTime(30_000);
    expect(repeat).toHaveBeenCalledTimes(1);
  });
});
