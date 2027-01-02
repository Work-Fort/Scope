import { createSyncSignal } from '../lib/sync-signal';
import { hostMinutesOfDay } from '../lib/time-zone';
import type { Urgency } from '../lib/urgency';
import {
  getAndroidNotificationPreferences,
  setAndroidNotificationPreferences,
  type NotificationPreferences,
} from '../lib/mobile';
import {
  applyMarkAllRead,
  applyNotification,
  applyReadUpdate,
  applySnapshot,
  emptyBellState,
  type BellState,
  type NotificationsReadUpdate,
} from './notification-read';
import { shellStorage } from '../lib/shell-storage';
import { withFort } from '../lib/forts';

export interface ShellNotification {
  id: number;
  service: string;
  title: string;
  body?: string;
  urgency: Urgency;
  route?: string;
  /** Upstream message ID; with the channel fields, builds a chat route when `route` is absent. */
  source_id?: number;
  /** Upstream channel name. */
  source_channel?: string;
  /** Upstream immutable channel UUID (preferred over the name). */
  source_channel_uuid?: string;
  /** Sound key the sender asked for (`workfort.common.v1.Notification.sound`); live deliveries only. */
  sound?: string;
  /** The catalog app it is about; its icon is shown instead of the service's. Notices of the shell only. */
  app?: { name: string; label: string; icon_url?: string };
  read: boolean;
  created_at: string;
}

const PREFS_STORAGE_KEY = 'wf-notification-prefs';
const DEFAULT_START = '22:00';
const DEFAULT_END = '07:00';
/** The repeat interval of critical alerts changes in steps of this many seconds. */
export const CRITICAL_REPEAT_STEP_SECONDS = 30;
export const CRITICAL_REPEAT_MAX_SECONDS = 3600;
const DEFAULT_CRITICAL_REPEAT_SECONDS = 90;

/** The nearest whole step from 0 (off) to the maximum. `NotificationPreferences.kt` rounds the same way. */
export function normalizeCriticalRepeat(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_CRITICAL_REPEAT_SECONDS;
  const steps = Math.round(raw / CRITICAL_REPEAT_STEP_SECONDS);
  return Math.min(CRITICAL_REPEAT_MAX_SECONDS, Math.max(0, steps * CRITICAL_REPEAT_STEP_SECONDS));
}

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
  return hostMinutesOfDay(new Date());
}

function normalizePrefs(raw?: Partial<NotificationPreferences> | null): NotificationPreferences {
  return {
    muted: Boolean(raw?.muted),
    quietHoursEnabled: Boolean(raw?.quietHoursEnabled),
    quietStart: normalizeTime(raw?.quietStart, DEFAULT_START),
    quietEnd: normalizeTime(raw?.quietEnd, DEFAULT_END),
    criticalWhileMuted: Boolean(raw?.criticalWhileMuted),
    criticalRepeatSeconds: normalizeCriticalRepeat(raw?.criticalRepeatSeconds),
    criticalFlash: Boolean(raw?.criticalFlash),
    directNotifications: Boolean(raw?.directNotifications),
  };
}

function loadInitialPrefs(): NotificationPreferences {
  const fromAndroid = typeof window !== 'undefined' ? getAndroidNotificationPreferences() : null;
  if (fromAndroid) {
    return normalizePrefs(fromAndroid);
  }
  if (typeof window !== 'undefined') {
    try {
      const saved = shellStorage.getItem(PREFS_STORAGE_KEY);
      if (saved) {
        return normalizePrefs(JSON.parse(saved) as Partial<NotificationPreferences>);
      }
    } catch {
      // Ignore malformed stored preferences.
    }
  }
  return normalizePrefs(null);
}

const [prefsSignal, setPrefsSignal] = createSyncSignal<NotificationPreferences>(loadInitialPrefs());
const [nowMinutes, setNowMinutes] = createSyncSignal<number>(currentMinutesOfDay());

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
      shellStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Ignore storage quota errors.
    }
  }
  setAndroidNotificationPreferences(normalized);
}

export const notificationPrefs = prefsSignal;

export const notificationSuppressionReason = (): 'muted' | 'quiet_hours' | null => {
  const prefs = prefsSignal();
  if (prefs.muted) return 'muted';
  if (prefs.quietHoursEnabled && isWithinQuietHours(nowMinutes(), prefs.quietStart, prefs.quietEnd)) {
    return 'quiet_hours';
  }
  return null;
};

export const isNotificationsSuppressed = (): boolean => notificationSuppressionReason() !== null;

/**
 * Whether a notification of this urgency must stay silent now. Critical ones
 * ignore quiet hours, and also the mute if the user allowed that.
 */
export function isUrgencySuppressed(urgency: string | undefined): boolean {
  if (urgency !== 'critical') return isNotificationsSuppressed();
  const prefs = prefsSignal();
  return prefs.muted && !prefs.criticalWhileMuted;
}

export function setCriticalWhileMuted(criticalWhileMuted: boolean): void {
  saveNotificationPrefs({ ...prefsSignal(), criticalWhileMuted });
}

/** Seconds between repeats of an unread critical alert, rounded to a whole step; 0 is off. */
export function setCriticalRepeatSeconds(criticalRepeatSeconds: number): void {
  saveNotificationPrefs({ ...prefsSignal(), criticalRepeatSeconds });
}

/** Android: blink the camera light with critical alerts. */
export function setCriticalFlash(criticalFlash: boolean): void {
  saveNotificationPrefs({ ...prefsSignal(), criticalFlash });
}

/** Android: connect to the fort directly instead of using push messages. */
export function setDirectNotifications(directNotifications: boolean): void {
  saveNotificationPrefs({ ...prefsSignal(), directNotifications });
}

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

const [bell, setBell] = createSyncSignal<BellState<ShellNotification>>(emptyBellState());
const [panelOpen, setPanelOpen] = createSyncSignal(false);

export const notificationPanelOpen = panelOpen;
export function openNotificationPanel(): void { setPanelOpen(true); }
export function closeNotificationPanel(): void { setPanelOpen(false); }
export function toggleNotificationPanel(): void { setPanelOpen((open) => !open); }

/**
 * Notices that the shell itself makes, with negative IDs. They are only in the
 * bell: the fort's store doesn't know them, and a list loaded from it keeps them.
 */
const [notices, setNotices] = createSyncSignal<{
  list: ShellNotification[];
  onRead: (id: number) => void;
}>({ list: [], onRead: () => {} });

/** Replaces the shell's own notices. `onRead` is called for one that was opened or dismissed. */
export function setShellNotices(list: ShellNotification[], onRead: (id: number) => void): void {
  if (list.length === 0 && notices().list.length === 0) return;
  setNotices({ list, onRead });
}
const unreadNotices = () => notices().list.filter((n) => !n.read);

/** The shell's unread notices first, then everything by time. */
export const notifications = (): ShellNotification[] => {
  const read = notices().list.filter((n) => n.read);
  const list = [...bell().list];
  for (const n of read) {
    const older = list.findIndex((m) => Date.parse(m.created_at) <= Date.parse(n.created_at));
    list.splice(older < 0 ? list.length : older, 0, n);
  }
  return [...unreadNotices(), ...list];
};
/** Unread critical notifications, newest first. */
export const criticalNotifications = (): ShellNotification[] => bell().critical;
export const unreadCount = (): number => bell().unread + unreadNotices().length;
/** Whether "mark all read" would change anything: critical ones stay unread until each is opened or dismissed. */
export const canMarkAllRead = (): boolean => bell().unread > bell().critical.length;

/** The fort whose notifications the bell has; null until the shell shows one. */
let currentBellFort: string | null = null;
export const bellFort = (): string | null => currentBellFort;

/** Another fort's bell: nothing of the earlier one stays. */
export function setBellFort(fort: string): void {
  if (currentBellFort === fort) return;
  const first = currentBellFort === null;
  currentBellFort = fort;
  if (first) return;
  revision += 1;
  setBell(emptyBellState());
}

/** Bumped by every local change, so a list requested before it is known to be out of date. */
let revision = 0;
/** "Mark read" requests the store may not have applied yet. */
const pendingWrites = new Set<Promise<unknown>>();

function postRead(path: string, init: RequestInit = {}): void {
  const request: Promise<unknown> = fetch(withFort(path, currentBellFort), { method: 'POST', ...init })
    .catch(() => {})
    .finally(() => pendingWrites.delete(request));
  pendingWrites.add(request);
}

export function addNotification(n: ShellNotification): void {
  revision += 1;
  setBell((s) => applyNotification(s, n));
}

export function markAllRead(): void {
  const upToId = bell().highWater;
  revision += 1;
  setBell((s) => applyMarkAllRead(s));

  // Tell the server to mark all as read (fire-and-forget).
  if (upToId > 0) {
    postRead('/api/notifications/read', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ up_to_id: upToId }),
    });
  }
}

/**
 * Apply a `notifications_read` update (shell WS push after a Sharkfin dismiss
 * or a click elsewhere). Decrements once per id not already applied, so
 * repeats and out-of-order delivery are safe.
 */
export function applyNotificationsRead(update: NotificationsReadUpdate): void {
  revision += 1;
  setBell((s) => applyReadUpdate(s, update));
}

/** Mark a single notification read (e.g. when the user clicks it). */
export function markNotificationRead(id: number): void {
  if (id < 0) return notices().onRead(id);
  const target = [...bell().critical, ...bell().list].find((n) => n.id === id);
  if (!target || target.read) return;
  applyNotificationsRead({ read_ids: [id] });

  // The server echoes the change over the shell WS; the reducer dedupes it.
  postRead(`/api/notifications/${encodeURIComponent(String(id))}/read`);
}

/** Give up on an undisturbed load after this many tries and show the last list. */
const MAX_RELOADS = 5;
let loading: Promise<void> | null = null;
let reloadWanted = false;

/**
 * Load the list and unread total from the API.
 *
 * A change that happens while the request is in flight may or may not be in the
 * response, so such a response is dropped and the list requested again. Calls
 * made during a load share it and cause one more request.
 */
export function fetchNotifications(): Promise<void> {
  reloadWanted = true;
  loading ??= load();
  return loading;
}

async function load(): Promise<void> {
  try {
    for (let reloads = 0; reloadWanted; reloads += 1) {
      reloadWanted = false;
      await Promise.all(pendingWrites);
      const requestedAt = revision;
      const fort = currentBellFort;
      const resp = await fetch(withFort('/api/notifications?limit=20', fort), { cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      if (fort !== currentBellFort) {
        reloadWanted = true;
        continue;
      }
      const disturbed = revision !== requestedAt || pendingWrites.size > 0;
      if (disturbed && reloads < MAX_RELOADS) {
        reloadWanted = true;
        continue;
      }
      setBell((s) => applySnapshot(s, data.notifications ?? [], Number(data.unread ?? 0), data.critical));
    }
  } catch {
    // Silently ignore -- live events will deliver new ones.
  } finally {
    loading = null;
  }
}
