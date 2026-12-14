import { createMemo, createSignal } from 'solid-js';
import {
  getAndroidNotificationPreferences,
  setAndroidNotificationPreferences,
  type NotificationPreferences,
} from '../lib/mobile';

export interface ShellNotification {
  id: number;
  service: string;
  title: string;
  body?: string;
  urgency: 'passive' | 'active';
  route?: string;
  /** Optional source channel, used to build a chat route when `route` is absent. */
  channel?: string;
  /** Optional source message ID, paired with `channel`. */
  message_id?: number | string;
  read: boolean;
  created_at: string;
}

const PREFS_STORAGE_KEY = 'wf-notification-prefs';
const DEFAULT_START = '22:00';
const DEFAULT_END = '07:00';

function parseTimeMinutes(raw: unknown, fallbackMinutes: number): number {
  if (typeof raw !== 'string') return fallbackMinutes;
  const parts = raw.trim().split(':');
  if (parts.length !== 2) return fallbackMinutes;
  const hour = Number.parseInt(parts[0], 10);
  const minute = Number.parseInt(parts[1], 10);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return fallbackMinutes;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return fallbackMinutes;
  return hour * 60 + minute;
}

function normalizeTime(raw: unknown, fallback: string): string {
  const fallbackMin = parseTimeMinutes(fallback, 22 * 60);
  const total = Math.max(0, Math.min(23 * 60 + 59, parseTimeMinutes(raw, fallbackMin)));
  const h = Math.floor(total / 60).toString().padStart(2, '0');
  const m = (total % 60).toString().padStart(2, '0');
  return `${h}:${m}`;
}

export function isWithinQuietHours(nowMinutes: number, startRaw: string, endRaw: string): boolean {
  const start = parseTimeMinutes(startRaw, 22 * 60);
  const end = parseTimeMinutes(endRaw, 7 * 60);
  if (start === end) return false;
  if (start < end) {
    return nowMinutes >= start && nowMinutes < end;
  }
  return nowMinutes >= start || nowMinutes < end;
}

function currentMinutesOfDay(): number {
  const now = new Date();
  return now.getHours() * 60 + now.getMinutes();
}

function normalizePrefs(raw?: Partial<NotificationPreferences> | null): NotificationPreferences {
  return {
    muted: Boolean(raw?.muted),
    quietHoursEnabled: Boolean(raw?.quietHoursEnabled),
    quietStart: normalizeTime(raw?.quietStart, DEFAULT_START),
    quietEnd: normalizeTime(raw?.quietEnd, DEFAULT_END),
  };
}

function loadInitialPrefs(): NotificationPreferences {
  const fromAndroid = typeof window !== 'undefined' ? getAndroidNotificationPreferences() : null;
  if (fromAndroid) {
    return normalizePrefs(fromAndroid);
  }
  if (typeof window !== 'undefined') {
    try {
      const saved = localStorage.getItem(PREFS_STORAGE_KEY);
      if (saved) {
        return normalizePrefs(JSON.parse(saved) as Partial<NotificationPreferences>);
      }
    } catch {
      // Ignore malformed stored preferences.
    }
  }
  return normalizePrefs(null);
}

const [prefsSignal, setPrefsSignal] = createSignal<NotificationPreferences>(loadInitialPrefs());
const [nowMinutes, setNowMinutes] = createSignal<number>(currentMinutesOfDay());

if (typeof window !== 'undefined') {
  window.setInterval(() => {
    setNowMinutes(currentMinutesOfDay());
  }, 30_000);
}

function saveNotificationPrefs(next: NotificationPreferences): void {
  const normalized = normalizePrefs(next);
  setPrefsSignal(normalized);
  setNowMinutes(currentMinutesOfDay());
  if (typeof window !== 'undefined') {
    try {
      localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Ignore storage quota errors.
    }
  }
  setAndroidNotificationPreferences(normalized);
}

export const notificationPrefs = prefsSignal;

export const notificationSuppressionReason = createMemo<'muted' | 'quiet_hours' | null>(() => {
  const prefs = prefsSignal();
  if (prefs.muted) return 'muted';
  if (prefs.quietHoursEnabled && isWithinQuietHours(nowMinutes(), prefs.quietStart, prefs.quietEnd)) {
    return 'quiet_hours';
  }
  return null;
});

export const isNotificationsSuppressed = createMemo<boolean>(
  () => notificationSuppressionReason() !== null,
);

export function setNotificationsMuted(muted: boolean): void {
  saveNotificationPrefs({ ...prefsSignal(), muted });
}

export function setQuietHours(enabled: boolean, start?: string, end?: string): void {
  const cur = prefsSignal();
  saveNotificationPrefs({
    ...cur,
    quietHoursEnabled: enabled,
    quietStart: start ?? cur.quietStart,
    quietEnd: end ?? cur.quietEnd,
  });
}

const [notificationList, setNotificationList] = createSignal<ShellNotification[]>([]);
const [unreadTotal, setUnreadTotal] = createSignal(0);
const [panelOpen, setPanelOpen] = createSignal(false);

export const notificationPanelOpen = panelOpen;
export function openNotificationPanel(): void { setPanelOpen(true); }
export function closeNotificationPanel(): void { setPanelOpen(false); }
export function toggleNotificationPanel(): void { setPanelOpen(!panelOpen()); }

export const notifications = notificationList;
export const unreadCount = unreadTotal;

export function addNotification(n: ShellNotification): void {
  setNotificationList((prev) => [n, ...prev]);
  if (!n.read) {
    setUnreadTotal((c) => c + 1);
  }
}

export function markAllRead(): void {
  setUnreadTotal(0);
  setNotificationList((prev) => prev.map((n) => ({ ...n, read: true })));

  // Tell the server to mark all as read (fire-and-forget).
  const latest = notificationList()[0];
  if (latest?.id) {
    fetch('/api/notifications/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ up_to_id: latest.id }),
    }).catch(() => {});
  }
}

/** Fetch initial notifications from the scope-server API. */
export async function fetchNotifications(): Promise<void> {
  try {
    const resp = await fetch('/api/notifications?limit=20');
    if (resp.ok) {
      const data = await resp.json();
      setNotificationList(data.notifications ?? []);
      setUnreadTotal(data.unread ?? 0);
    }
  } catch {
    // Silently ignore -- WS will deliver new ones.
  }
}
