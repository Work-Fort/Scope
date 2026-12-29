import {
  closeCriticalNotifications,
  DESKTOP_CRITICAL_HANDLED_EVENT,
  DESKTOP_OPEN_ROUTE_EVENT,
  dismissAndroidCritical,
  isAndroid,
  isDesktopApp,
  listenHost,
  OIDC_CALLBACK_EVENT,
  showDesktopNotification,
} from './mobile';
import { watchCriticalAlerts } from './critical-alerts';
import { notificationRoute, OPEN_ROUTE_EVENT } from './deep-link';
import { fortLabel, forts, routeInFort } from './forts';
import { hostHas } from './host';
import { playNotificationSound, soundHandled, toastSilent } from './notification-sounds';
import {
  bellFort,
  fetchNotifications,
  isUrgencySuppressed,
  markNotificationRead,
  type ShellNotification,
} from '../stores/notifications';

let installed = false;

/**
 * Whether to raise a native desktop notification: never while it is suppressed
 * (muted, quiet hours), and not while the user is looking at the focused window.
 */
export function shouldShowNative(opts: { suppressed: boolean; focused: boolean; hidden: boolean }): boolean {
  if (opts.suppressed) return false;
  return opts.hidden || !opts.focused;
}

/** Hands a clicked toast's route to the shell router (`workfort:open-route`). */
export function forwardOpenRoute(route: unknown): void {
  if (typeof route !== 'string' || !route.startsWith('/')) return;
  window.dispatchEvent(new CustomEvent(OPEN_ROUTE_EVENT, { detail: route }));
}

function showNative(n: ShellNotification, route: string | null, silent: boolean): void {
  // The app raises the toast, so that its click can carry the route.
  const criticalId = n.urgency === 'critical' ? n.id : undefined;
  // It can outlive this fort's page: its click leads back there. Of several forts it says which.
  const fort = bellFort();
  const title = fort && forts().length > 1 ? `${fortLabel(fort)}: ${n.title}` : n.title;
  const target = fort && route ? routeInFort(route, fort) : route;
  void showDesktopNotification({ title, body: n.body, route: target, silent, criticalId }).catch(() => {
    // Ignore: the bell still has the notification.
  });
}

/** Desktop: a new notification that came over `/ws/shell`. */
export const alertNewNotification = (n: ShellNotification & { quiet?: boolean }): void => {
  if (!n.quiet) alertDesktop(n, notificationRoute(n));
};

/** Plays the app's sound and raises a native toast, respecting mute/quiet/focus. */
function alertDesktop(n: ShellNotification, route: string | null): void {
  const suppressed = isUrgencySuppressed(n.urgency);
  const show = shouldShowNative({
    suppressed,
    focused: document.hasFocus(),
    hidden: document.hidden,
  });
  const req = { service: n.service, sound: n.sound, urgency: n.urgency };
  const played = soundHandled(req);
  if (!show) {
    // In the focused window the in-app alert replaces the toast, but only the
    // toast can play the system sound.
    if (n.urgency === 'critical' && !suppressed) {
      void played.then((silent) => {
        if (!silent) showNative(n, route, false);
      });
    }
    return;
  }
  void toastSilent(req, played).then((silent) => showNative(n, route, silent));
}

/**
 * Connects the shell to its app. The bell's changes and the apps' badges come
 * over `/ws/shell` everywhere (`stores/services.ts`).
 *
 * The browser gets the repeated sound of unread critical notifications. Android's
 * notification service shows the tray notifications and plays their sounds: it is
 * only told which critical ones were read. On desktop:
 * - `workfort://oidc-callback` → `workfort:oidc-callback` window event the sign-in form handles.
 * - an unread critical notification → sound and native toast again every repeat interval, until
 *   it is read; `workfort://critical-handled` (its toast was clicked or closed) reads it.
 * - `workfort://open-route` (toast clicked) → `workfort:open-route` window event the shell routes.
 */
export function installDesktopBridge(): void {
  if (installed) return;
  installed = true;

  if (isAndroid()) {
    // With several forts, once the page has told the app which one it shows.
    if (!hostHas('switch_fort')) void fetchNotifications();
    watchCriticalAlerts({
      cleared: (gone) => {
        for (const n of gone) if (n.source_id !== undefined) dismissAndroidCritical(n.service, n.source_id);
      },
    });
    return;
  }

  if (!isDesktopApp()) {
    watchCriticalAlerts({
      repeat: (n) => void playNotificationSound({ service: n.service, sound: n.sound, urgency: n.urgency }).catch(() => {}),
    });
    return;
  }

  void listenHost<string>(OIDC_CALLBACK_EVENT, (url) => {
    if (url) window.dispatchEvent(new CustomEvent('workfort:oidc-callback', { detail: url }));
  });
  void listenHost<string>(DESKTOP_OPEN_ROUTE_EVENT, forwardOpenRoute);
  void listenHost<number>(DESKTOP_CRITICAL_HANDLED_EVENT, (id) => markNotificationRead(id));
  watchCriticalAlerts({
    repeat: (n) => alertDesktop(n, notificationRoute(n)),
    cleared: (gone, noneLeft) => {
      void closeCriticalNotifications(gone.map((n) => n.id), noneLeft).catch(() => {});
    },
  });
}
