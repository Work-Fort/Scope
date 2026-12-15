import {
  DESKTOP_NOTIFICATION_EVENT,
  DESKTOP_NOTIFICATIONS_READ_EVENT,
  DESKTOP_OPEN_ROUTE_EVENT,
  isAndroid,
  isTauri,
  listenTauri,
  OIDC_CALLBACK_EVENT,
  showDesktopNotification,
  type DesktopNotificationPayload,
} from './mobile';
import { notificationRoute, OPEN_ROUTE_EVENT } from './deep-link';
import type { NotificationsReadUpdate } from '../stores/notification-read';
import {
  addNotification,
  applyNotificationsRead,
  fetchNotifications,
  isNotificationsSuppressed,
  scheduleNotificationsResync,
  type ShellNotification,
} from '../stores/notifications';

let installed = false;

/** Maps a desktop notification event to the shell notification store shape. */
export function toShellNotification(p: DesktopNotificationPayload, fallbackId: number): ShellNotification {
  return {
    id: typeof p.id === 'number' ? p.id : fallbackId,
    service: p.service,
    title: p.title,
    body: p.body ?? undefined,
    urgency: p.urgency === 'active' ? 'active' : 'passive',
    route: p.route ?? undefined,
    read: false,
    created_at: p.created_at,
  };
}

/**
 * Whether to raise a native desktop notification: never while muted / in quiet
 * hours, and not while the user is looking at the focused window.
 */
export function shouldShowNative(opts: { suppressed: boolean; focused: boolean; hidden: boolean }): boolean {
  if (opts.suppressed) return false;
  return opts.hidden || !opts.focused;
}

/** The route a desktop toast click opens: the payload route, else its channel. */
export function toastRoute(p: Pick<DesktopNotificationPayload, 'route' | 'channel'>): string | null {
  return notificationRoute({ route: p.route, source_channel: p.channel });
}

/** Hands a clicked toast's route to the shell router (`workfort:open-route`). */
export function forwardOpenRoute(route: unknown): void {
  if (typeof route !== 'string' || !route.startsWith('/')) return;
  window.dispatchEvent(new CustomEvent(OPEN_ROUTE_EVENT, { detail: route }));
}

function showNative(n: ShellNotification, route: string | null): void {
  // Rust raises the toast so its click can carry the route (the
  // tauri-plugin-notification web shim drops clicks on Linux).
  void showDesktopNotification({ title: n.title, body: n.body, route }).catch(() => {
    // Ignore: the bell still has the notification.
  });
}

/**
 * Desktop (non-Android Tauri) bridge for Rust-side events:
 * - `workfort://oidc-callback` → `workfort:oidc-callback` window event the sign-in form handles.
 * - `workfort://notification` → shell bell + native notification (respecting mute/quiet/focus).
 * - `workfort://notifications-read` (messages read in Sharkfin) → lowers the shell bell.
 * - `workfort://open-route` (toast clicked) → `workfort:open-route` window event the shell routes.
 *
 * Rust stores every change before it emits the event, so the bell reloads its
 * list once both listeners exist (events emitted before that are lost) and after
 * each event (a list loaded just before the event may already include it, and
 * would then be counted twice).
 */
export function installDesktopBridge(): void {
  if (installed || !isTauri() || isAndroid()) return;
  installed = true;

  void listenTauri<string>(OIDC_CALLBACK_EVENT, (url) => {
    if (url) window.dispatchEvent(new CustomEvent('workfort:oidc-callback', { detail: url }));
  });

  void listenTauri<string>(DESKTOP_OPEN_ROUTE_EVENT, forwardOpenRoute);

  let localId = -1;
  const onNotification = listenTauri<DesktopNotificationPayload>(DESKTOP_NOTIFICATION_EVENT, (payload) => {
    const n = toShellNotification(payload, localId--);
    addNotification(n);
    scheduleNotificationsResync();
    if (
      shouldShowNative({
        suppressed: isNotificationsSuppressed(),
        focused: document.hasFocus(),
        hidden: document.hidden,
      })
    ) {
      showNative(n, toastRoute(payload));
    }
  });

  const onRead = listenTauri<NotificationsReadUpdate>(DESKTOP_NOTIFICATIONS_READ_EVENT, (update) => {
    applyNotificationsRead(update);
    scheduleNotificationsResync();
  });

  void Promise.allSettled([onNotification, onRead]).then(() => fetchNotifications());
}
