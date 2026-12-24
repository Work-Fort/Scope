import {
  DESKTOP_NOTIFICATION_EVENT,
  DESKTOP_NOTIFICATIONS_READ_EVENT,
  DESKTOP_OPEN_ROUTE_EVENT,
  DESKTOP_SERVICE_BADGE_EVENT,
  getServiceBadges,
  isAndroid,
  isTauri,
  listenTauri,
  OIDC_CALLBACK_EVENT,
  showDesktopNotification,
  type DesktopNotificationPayload,
} from './mobile';
import { notificationRoute, OPEN_ROUTE_EVENT } from './deep-link';
import type { NotificationsReadUpdate } from '../stores/notification-read';
import { replaceServiceBadges, setServiceBadge } from '../stores/service-badges';
import { expectsScopeSound, handledByScope, isValidSoundKey, playNotificationSound } from './notification-sounds';

/** Longest a toast waits for the app's sound to start (first fetch of a sound). */
const TOAST_SOUND_WAIT_MS = 1500;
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
    ...(isValidSoundKey(p.sound) ? { sound: p.sound } : {}),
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

function showNative(n: ShellNotification, route: string | null, silent: boolean): void {
  // Rust raises the toast so its click can carry the route (the
  // tauri-plugin-notification web shim drops clicks on Linux).
  void showDesktopNotification({ title: n.title, body: n.body, route, silent }).catch(() => {
    // Ignore: the bell still has the notification.
  });
}

/**
 * Keeps the shell bell in step with the local store (desktop and Android):
 * - `workfort://notification` → adds it to the bell, then calls `onNew`.
 * - `workfort://notifications-read` (messages read in Sharkfin) → lowers the bell.
 *
 * Rust stores every change before it emits the event, so the bell reloads its
 * list once both listeners exist (events emitted before that are lost) and after
 * each event (a list loaded just before the event may already include it, and
 * would then be counted twice).
 */
function installBellEvents(onNew?: (n: ShellNotification, payload: DesktopNotificationPayload) => void): void {
  let localId = -1;
  const onNotification = listenTauri<DesktopNotificationPayload>(DESKTOP_NOTIFICATION_EVENT, (payload) => {
    const n = toShellNotification(payload, localId--);
    addNotification(n);
    scheduleNotificationsResync();
    onNew?.(n, payload);
  });

  const onRead = listenTauri<NotificationsReadUpdate>(DESKTOP_NOTIFICATIONS_READ_EVENT, (update) => {
    applyNotificationsRead(update);
    scheduleNotificationsResync();
  });

  void Promise.allSettled([onNotification, onRead]).then(() => fetchNotifications());
}

/** Plays the app's sound and raises a native toast, respecting mute/quiet/focus. */
function alertDesktop(n: ShellNotification, payload: DesktopNotificationPayload): void {
  const show = shouldShowNative({
    suppressed: isNotificationsSuppressed(),
    focused: document.hasFocus(),
    hidden: document.hidden,
  });
  const req = { service: n.service, sound: n.sound, urgency: n.urgency };
  const played = playNotificationSound(req)
    .catch(() => 'system' as const)
    .then((outcome) => handledByScope(outcome));
  if (!show) return;
  // A slow first fetch must not hold the toast back: after the wait, assume
  // Scope plays the sound if one applies.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(expectsScopeSound(req)), TOAST_SOUND_WAIT_MS);
  });
  void Promise.race([played, waited]).then((silent) => {
    clearTimeout(timer);
    showNative(n, toastRoute(payload), silent);
  });
}

/**
 * Tauri bridge for Rust-side events. On Android only the bell's events
 * ({@link installBellEvents}): its notification service shows the tray
 * notifications and plays their sounds. On desktop also:
 * - `workfort://oidc-callback` → `workfort:oidc-callback` window event the sign-in form handles.
 * - a new notification → the app's notification sound + native notification
 *   (silent when Scope played the sound).
 * - `workfort://open-route` (toast clicked) → `workfort:open-route` window event the shell routes.
 * - `workfort://service-badge` → one app's launcher badge count; the full map is
 *   hydrated with `get_service_badges` once the listener exists, so on-connect
 *   `badge` frames received before the webview loaded are not missed.
 */
export function installDesktopBridge(): void {
  if (installed || !isTauri()) return;
  installed = true;

  if (isAndroid()) {
    installBellEvents();
    return;
  }

  void listenTauri<string>(OIDC_CALLBACK_EVENT, (url) => {
    if (url) window.dispatchEvent(new CustomEvent('workfort:oidc-callback', { detail: url }));
  });

  void listenTauri<string>(DESKTOP_OPEN_ROUTE_EVENT, forwardOpenRoute);

  installBellEvents(alertDesktop);

  void listenTauri<{ service?: unknown; count?: unknown }>(DESKTOP_SERVICE_BADGE_EVENT, (p) => {
    setServiceBadge(p?.service, p?.count);
  }).then(() => hydrateServiceBadges());
}

/** Loads the current badge counts from Rust (startup, reload). */
export async function hydrateServiceBadges(): Promise<void> {
  const all = await getServiceBadges().catch(() => null);
  if (all) replaceServiceBadges(all);
}
