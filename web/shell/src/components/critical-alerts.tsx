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
 */
const CriticalAlerts: Component = () => {
  const open = useOpenNotification();
  const more = () => criticalNotifications().length - MAX_SHOWN;

  return (
    <>
      <For each={criticalNotifications().slice(0, MAX_SHOWN)}>
        {(n, i) => (
          <div class="shell-banner critical-alert">
            <void-alert
              color="error"
              role="alert"
              data-critical-alert={n.id}
              close-on-right-click
              close-on-swipe
              close-on-two-finger-tap
              ref={voidOn('void-alert', 'void-close', () => markNotificationRead(n.id))}
            >
              <void-alert-title>
                <void-badge color="error">Critical</void-badge> {n.title}
              </void-alert-title>
              <void-alert-description>
                {n.body || n.service}
                <Show when={more() > 0 && i() === MAX_SHOWN - 1}>
                  <span class="critical-alert__more">
                    {more()} more critical {more() === 1 ? 'notification' : 'notifications'}
                  </span>
                </Show>
              </void-alert-description>
              <Show when={notificationRoute(n)}>
                <void-alert-actions>
                  <void-button size="sm" variant="filled" ref={voidOn('void-button', 'void-click', () => open(n))}>
                    Open
                  </void-button>
                </void-alert-actions>
              </Show>
              <void-alert-close>
                <button type="button" aria-label="Dismiss">&times;</button>
              </void-alert-close>
            </void-alert>
          </div>
        )}
      </For>
    </>
  );
};

export default CriticalAlerts;
