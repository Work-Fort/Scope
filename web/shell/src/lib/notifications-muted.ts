import { createEffect, createRoot, on } from 'solid-js';
import { isNotificationsSuppressed } from '../stores/notifications';

/**
 * Host "notifications muted" flag exposed to service remotes.
 *
 * Contract for remotes (e.g. Sharkfin's @mention / new-message chimes):
 * - `window.__WORKFORT_NOTIFICATIONS_MUTED__` is `true` while Scope suppresses
 *   notifications (the mute toggle is on, or quiet hours are active); the
 *   global is deleted otherwise. Treat undefined as "not muted".
 * - `<html data-notifications-muted="true">` mirrors it (absent when not muted).
 * - `window` receives a `workfort:notifications-muted` CustomEvent
 *   (`detail: { muted: boolean }`) only when the value changes, including when
 *   quiet hours start or end.
 *
 * Installed at startup, before remotes mount, on desktop, Android and the web.
 */
declare global {
  interface Window {
    __WORKFORT_NOTIFICATIONS_MUTED__?: true;
  }
}

const EVENT = 'workfort:notifications-muted';

let applied: boolean | undefined;
let installed = false;

function publish(muted: boolean): void {
  if (muted) {
    window.__WORKFORT_NOTIFICATIONS_MUTED__ = true;
    document.documentElement.dataset.notificationsMuted = 'true';
  } else {
    delete window.__WORKFORT_NOTIFICATIONS_MUTED__;
    delete document.documentElement.dataset.notificationsMuted;
  }
}

function apply(muted: boolean): void {
  publish(muted);
  if (muted === applied) return;
  const first = applied === undefined;
  applied = muted;
  // Remotes read the globals at mount; the event is only for changes.
  if (!first) window.dispatchEvent(new CustomEvent(EVENT, { detail: { muted } }));
}

/** Publishes the muted flag. Call once at startup, before remotes mount. */
export function installNotificationsMuted(): void {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  apply(isNotificationsSuppressed());
  createRoot(() => {
    createEffect(on(isNotificationsSuppressed, (muted) => apply(muted), { defer: true }));
  });
}
