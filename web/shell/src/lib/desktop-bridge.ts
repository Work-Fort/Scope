import {
  DESKTOP_NOTIFICATION_EVENT,
  isAndroid,
  isTauri,
  listenTauri,
  OIDC_CALLBACK_EVENT,
  type DesktopNotificationPayload,
} from './mobile';
import { addNotification, isNotificationsSuppressed, type ShellNotification } from '../stores/notifications';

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

async function ensurePermission(): Promise<boolean> {
  if (typeof Notification === 'undefined') return false;
  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied') return false;
  try {
    return (await Notification.requestPermission()) === 'granted';
  } catch {
    return false;
  }
}

function showNative(n: ShellNotification): void {
  void ensurePermission().then((granted) => {
    if (!granted) return;
    try {
      // tauri-plugin-notification replaces window.Notification with a native shim.
      new Notification(n.title, { body: n.body });
    } catch {
      // Ignore: the bell still has the notification.
    }
  });
}

/**
 * Desktop (non-Android Tauri) bridge for Rust-side events:
 * - `workfort://oidc-callback` → `workfort:oidc-callback` window event the sign-in form handles.
 * - `workfort://notification` → shell bell + native notification (respecting mute/quiet/focus).
 */
export function installDesktopBridge(): void {
  if (installed || !isTauri() || isAndroid()) return;
  installed = true;

  void listenTauri<string>(OIDC_CALLBACK_EVENT, (url) => {
    if (url) window.dispatchEvent(new CustomEvent('workfort:oidc-callback', { detail: url }));
  });

  let localId = -1;
  void listenTauri<DesktopNotificationPayload>(DESKTOP_NOTIFICATION_EVENT, (payload) => {
    const n = toShellNotification(payload, localId--);
    addNotification(n);
    if (
      shouldShowNative({
        suppressed: isNotificationsSuppressed(),
        focused: document.hasFocus(),
        hidden: document.hidden,
      })
    ) {
      showNative(n);
    }
  });
}
