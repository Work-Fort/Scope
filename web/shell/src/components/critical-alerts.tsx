import { For, Show, type Component } from 'solid-js';
import { criticalNotifications, markNotificationRead } from '../stores/notifications';
import { notificationRoute } from '../lib/deep-link';
import { useOpenNotification } from '../lib/open-notification';
import { voidOn } from '../lib/void-events';

/** Most alerts shown at once; the next one appears when one of them is handled. */
export const MAX_SHOWN = 2;

/**
 * Unread critical notifications, on top of every app until each is opened or
 * dismissed (here, on the desktop toast, on the phone or in the app itself).
 * Goes directly inside a `<void-toast-container>`.
 */
const CriticalAlerts: Component = () => {
  const open = useOpenNotification();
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
              <void-badge color="error">Critical</void-badge> {n.title}
            </void-toast-title>
            <void-toast-description>
              {n.body || n.service}
              <Show when={more() > 0 && i() === MAX_SHOWN - 1}>
                <span class="critical-alert__more">
                  {more()} more critical {more() === 1 ? 'notification' : 'notifications'}
                </span>
              </Show>
            </void-toast-description>
            <Show when={notificationRoute(n)}>
              <void-toast-actions>
                <void-button size="sm" variant="filled" ref={voidOn('void-button', 'void-click', () => open(n))}>
                  Open
                </void-button>
              </void-toast-actions>
            </Show>
            <void-toast-close>
              <button type="button" aria-label="Dismiss">&times;</button>
            </void-toast-close>
          </void-toast>
        )}
      </For>
    </>
  );
};

export default CriticalAlerts;
