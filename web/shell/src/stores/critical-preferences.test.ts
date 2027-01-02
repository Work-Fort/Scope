import { afterEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from '../lib/saved-settings.fixture';
import {
  isUrgencySuppressed,
  normalizeCriticalRepeat,
  notificationPrefs,
  notificationSuppressionReason,
  setCriticalFlash,
  setCriticalRepeatSeconds,
  setCriticalWhileMuted,
  setNotificationsMuted,
  setQuietHours,
} from './notifications';

describe('critical alert preferences', () => {
  afterEach(() => {
    setNotificationsMuted(false);
    setQuietHours(false, '22:00', '07:00');
    setCriticalWhileMuted(false);
    setCriticalRepeatSeconds(90);
    setCriticalFlash(false);
    delete window.WorkFortAndroid;
  });

  it('come through quiet hours', () => {
    const now = new Date().getHours();
    const hour = (h: number) => `${String((h + 24) % 24).padStart(2, '0')}:00`;
    setQuietHours(true, hour(now - 1), hour(now + 2));
    expect(notificationSuppressionReason()).toBe('quiet_hours');
    expect(isUrgencySuppressed('active')).toBe(true);
    expect(isUrgencySuppressed('critical')).toBe(false);
  });

  it('are muted with everything else unless the user allows them', () => {
    setNotificationsMuted(true);
    expect(isUrgencySuppressed('critical')).toBe(true);
    setCriticalWhileMuted(true);
    expect(isUrgencySuppressed('critical')).toBe(false);
    expect(isUrgencySuppressed('active')).toBe(true);
    expect(isUrgencySuppressed(undefined)).toBe(true);
  });

  it('repeat in whole steps of 30 seconds, from off to an hour', () => {
    const cases: [unknown, number][] = [
      [0, 0], [-30, 0], [14, 0], [15, 30], [30, 30], [100, 90], [3600, 3600], [9999, 3600],
      [undefined, 90], ['60', 90], [NaN, 90],
    ];
    for (const [raw, want] of cases) expect(normalizeCriticalRepeat(raw), String(raw)).toBe(want);
  });

  it('are stored and handed to Android', () => {
    const setNotificationPreferences = vi.fn((json: string) => json);
    window.WorkFortAndroid = { setNotificationPreferences } as unknown as typeof window.WorkFortAndroid;
    setCriticalFlash(true);
    setCriticalWhileMuted(true);
    setCriticalRepeatSeconds(60);
    const want = { criticalFlash: true, criticalWhileMuted: true, criticalRepeatSeconds: 60 };
    expect(notificationPrefs()).toMatchObject(want);
    expect(JSON.parse(setNotificationPreferences.mock.lastCall![0])).toMatchObject(want);
    expect(JSON.parse(savedSettings.getItem('wf-notification-prefs')!)).toMatchObject(want);
  });
});
