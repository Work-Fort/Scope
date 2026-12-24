/**
 * Keeps alerting while a `critical` notification is unread: every
 * `criticalRepeatSeconds` until it is opened, dismissed or read elsewhere.
 *
 * On Android the notification service repeats the alert itself (it also runs
 * without the WebView), so there the shell only reports what was read.
 */
import { createEffect, createMemo, createRoot } from 'solid-js';
import {
  criticalNotifications,
  isUrgencySuppressed,
  notificationPrefs,
  type ShellNotification,
} from '../stores/notifications';

export interface CriticalAlertHooks {
  /** Alerts again for the newest unread critical notification. Omit to never repeat. */
  repeat?: (n: ShellNotification) => void;
  /** Critical notifications that are no longer unread. */
  cleared?: (gone: ShellNotification[], noneLeft: boolean) => void;
}

/** Watches the unread critical notifications. Returns a function that stops it. */
export function watchCriticalAlerts(hooks: CriticalAlertHooks): () => void {
  let timer: ReturnType<typeof setInterval> | undefined;
  let known: ShellNotification[] = [];

  const dispose = createRoot((disposeRoot) => {
    createEffect(criticalNotifications, (unread) => {
      const ids = new Set(unread.map((n) => n.id));
      const gone = known.filter((n) => !ids.has(n.id));
      known = unread;
      if (gone.length > 0) hooks.cleared?.(gone, unread.length === 0);
    });
    // Memos, because an effect runs again on every change of the bell, also when
    // its value is the same: other traffic would keep postponing the repeat.
    const newestId = createMemo(() => criticalNotifications()[0]?.id);
    const seconds = createMemo(() => notificationPrefs().criticalRepeatSeconds);
    // Restarts for a newer notification, which has just alerted by itself.
    createEffect(
      () => ({ id: newestId(), every: seconds() }),
      ({ id, every }) => {
        clearInterval(timer);
        timer = undefined;
        if (!hooks.repeat || id === undefined || every <= 0) return;
        timer = setInterval(() => {
          const newest = criticalNotifications()[0];
          if (newest && !isUrgencySuppressed('critical')) hooks.repeat?.(newest);
        }, every * 1000);
      },
    );
    return disposeRoot;
  });

  return () => {
    clearInterval(timer);
    dispose();
  };
}
