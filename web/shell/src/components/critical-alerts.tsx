import { For, Show, onCleanup, type Component } from 'solid-js';
import { criticalNotifications, markNotificationRead, type ShellNotification } from '../stores/notifications';
import { notificationRoute } from '../lib/deep-link';
import { useOpenNotification } from '../lib/open-notification';
import { closeOverlays } from '../lib/overlays';
import { plainText } from '../lib/plain-text';
import { createSyncSignal } from '../lib/sync-signal';
import { voidOn } from '../lib/void-events';
import ToastButtons from './toast-buttons';

/** Most alerts shown at once; the next one appears when one of them is handled. */
export const MAX_SHOWN = 2;

/** How long ago, in its largest whole unit ("2 min"); empty in the first minute and for a time that can't be read. */
export function age(createdAt: string, now: number): string {
  const minutes = Math.floor((now - Date.parse(createdAt)) / 60_000);
  if (!(minutes >= 1)) return '';
  const [value, unit] =
    minutes < 60 ? [minutes, 'minute'] : minutes < 1440 ? [Math.floor(minutes / 60), 'hour'] : [Math.floor(minutes / 1440), 'day'];
  return new Intl.NumberFormat('en', { style: 'unit', unit, unitDisplay: 'short' }).format(value);
}

/**
 * Unread critical notifications, on top of every app until each is opened or
 * dismissed (here, on the desktop toast, on the phone or in the app itself).
 * Goes directly inside a `<void-toast-container>`.
 */
const CriticalAlerts: Component = () => {
  const open = useOpenNotification();
  const [tick, setTick] = createSyncSignal(0);
  const clock = setInterval(() => setTick((t) => t + 1), 15_000);
  // Read at each use: a new alert must not be measured with the last tick.
  const now = () => (tick(), Date.now());
  onCleanup(() => clearInterval(clock));
  // What is open on top of the page would cover the message. When the user keeps
  // a dialog open, the alert stays too; when the alert is gone by then (dismissed,
  // or a second press), there is nothing left to open.
  const openMessage = async (n: ShellNotification) => {
    if ((await closeOverlays()) && criticalNotifications().some((c) => c.id === n.id)) open(n);
  };
  const more = () => criticalNotifications().length - MAX_SHOWN;

  return (
    <>
      <For each={criticalNotifications().slice(0, MAX_SHOWN)}>
        {(n, i) => (
          <void-toast
            color="error"
            duration={0}
            data-critical-alert={n.id}
            close-on-right-click
            close-on-swipe
            close-on-two-finger-tap
            ref={voidOn('void-toast', 'void-close', () => markNotificationRead(n.id))}
          >
            <void-toast-title>
              <span class="critical-alert__head">
                <void-badge color="error">Critical</void-badge>
                <span class="critical-alert__title">{n.title}</span>
                <Show when={age(n.created_at, now())}>
                  {(text) => <time class="critical-alert__quiet" datetime={n.created_at}>{text()}</time>}
                </Show>
              </span>
            </void-toast-title>
            <void-toast-description>
              <span class="critical-alert__text">{plainText(n.body ?? '') || n.service}</span>
              <Show when={more() > 0 && i() === MAX_SHOWN - 1}>
                <span class="critical-alert__more critical-alert__quiet">
                  {more()} more critical {more() === 1 ? 'notification' : 'notifications'}
                </span>
              </Show>
            </void-toast-description>
            <ToastButtons action={notificationRoute(n) ? 'Open' : undefined} onAction={() => void openMessage(n)} />
          </void-toast>
        )}
      </For>
    </>
  );
};

export default CriticalAlerts;
