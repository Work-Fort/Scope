import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from './saved-settings.fixture';
import { flush } from 'solid-js';

const EVENT = 'workfort:notifications-muted';
let seen: Array<{ muted: boolean }> = [];
const record = (e: Event) => seen.push((e as CustomEvent<{ muted: boolean }>).detail);

// Both modules keep state: load fresh copies per test.
async function load() {
  vi.resetModules();
  const store = await import('../stores/notifications');
  const muted = await import('./notifications-muted');
  muted.installNotificationsMuted();
  return store;
}

function published() {
  return [window.__WORKFORT_NOTIFICATIONS_MUTED__, document.documentElement.dataset.notificationsMuted];
}

beforeEach(() => {
  seen = [];
  savedSettings.clear();
  window.addEventListener(EVENT, record);
});

afterEach(() => {
  window.removeEventListener(EVENT, record);
  vi.useRealTimers();
  delete window.__WORKFORT_NOTIFICATIONS_MUTED__;
  delete document.documentElement.dataset.notificationsMuted;
});

describe('notifications muted flag', () => {
  it('is unset when not muted at startup, without an event', async () => {
    await load();
    expect(published()).toEqual([undefined, undefined]);
    expect(document.documentElement.hasAttribute('data-notifications-muted')).toBe(false);
    expect(seen).toEqual([]);
  });

  it('is published before remotes mount when muted at startup', async () => {
    savedSettings.setItem('wf-notification-prefs', JSON.stringify({ muted: true }));
    await load();
    expect(published()).toEqual([true, 'true']);
    expect(seen).toEqual([]);
  });

  it('follows the mute toggle on and off', async () => {
    const store = await load();
    store.setNotificationsMuted(true);
    flush();
    expect(published()).toEqual([true, 'true']);
    expect(seen).toEqual([{ muted: true }]);

    store.setNotificationsMuted(false);
    flush();
    expect(published()).toEqual([undefined, undefined]);
    expect(seen).toEqual([{ muted: true }, { muted: false }]);
  });

  it('does not repeat the event when the value does not change', async () => {
    // Midday: quiet hours end is exclusive, so the real clock at 23:59 would be outside them.
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 16, 12, 0, 0));
    const store = await load();
    store.setNotificationsMuted(true);
    flush();
    store.setNotificationsMuted(true);
    flush();
    // Quiet hours on while already muted: still muted.
    store.setQuietHours(true, '00:00', '23:59');
    flush();
    store.setNotificationsMuted(false); // still muted by quiet hours
    flush();
    expect(published()).toEqual([true, 'true']);
    expect(seen).toEqual([{ muted: true }]);
  });

  it('fires when quiet hours start and end on the clock tick', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 16, 21, 59, 0));
    const store = await load();
    store.setQuietHours(true, '22:00', '07:00');
    flush();
    expect(published()).toEqual([undefined, undefined]);
    expect(seen).toEqual([]);

    vi.advanceTimersByTime(60_000); // 22:00
    flush();
    expect(published()).toEqual([true, 'true']);
    expect(seen).toEqual([{ muted: true }]);

    vi.advanceTimersByTime(60_000); // more ticks inside quiet hours
    flush();
    expect(seen).toEqual([{ muted: true }]);

    vi.setSystemTime(new Date(2026, 11, 17, 6, 59, 45));
    vi.advanceTimersByTime(30_000); // 07:00
    flush();
    expect(published()).toEqual([undefined, undefined]);
    expect(seen).toEqual([{ muted: true }, { muted: false }]);
  });
});
