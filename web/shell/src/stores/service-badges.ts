// Per-service app badge counts (open actions), driven by the services'
// `{"type":"badge","count":N}` notification frames. Shown on the 9-dot app
// launcher; entirely separate from the bell's unread count and
// `markAllRead` / `notifications_read`.

import { createSyncSignal } from '../lib/sync-signal';

const [badges, setBadges] = createSyncSignal<Record<string, number>>({});

function validCount(count: unknown): number | null {
  return typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : null;
}

/** Current badge counts by service name (only non-zero counts). */
export const serviceBadges = badges;

/** A service's badge count (0 when it has none). */
export function serviceBadge(service: string): number {
  return badges()[service] ?? 0;
}

/** Sets one service's count; `0` (or an invalid count) clears it. */
export function setServiceBadge(service: unknown, count: unknown): void {
  if (typeof service !== 'string' || !service) return;
  const n = validCount(count) ?? 0;
  setBadges((prev) => {
    if ((prev[service] ?? 0) === n) return prev;
    const next = { ...prev };
    if (n > 0) next[service] = n;
    else delete next[service];
    return next;
  });
}

/** Replaces every count (initial hydration); invalid entries are dropped. */
export function replaceServiceBadges(all: unknown): void {
  const next: Record<string, number> = {};
  if (all && typeof all === 'object' && !Array.isArray(all)) {
    for (const [service, count] of Object.entries(all as Record<string, unknown>)) {
      const n = validCount(count);
      if (n) next[service] = n;
    }
  }
  setBadges(next);
}

/** Clears every count (fort switch, sign-out). */
export function clearServiceBadges(): void {
  setBadges({});
}

/** Sum of the counts of the given services. */
export function totalServiceBadges(services: readonly string[]): number {
  const all = badges();
  return services.reduce((sum, name) => sum + (all[name] ?? 0), 0);
}

/** Badge text, capped at `99+`. */
export function formatBadgeCount(count: number): string {
  return count > 99 ? '99+' : String(count);
}
