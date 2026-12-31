// SPDX-License-Identifier: Apache-2.0
/**
 * `window.WorkFortAndroid` on a loopback host: what the Android app's Kotlin side
 * offers the shell, over the host's commands. It has no native object behind it, so the host checks
 * every call (`docs/frontend/host-bridge.md`).
 *
 * The shell reads it synchronously. So the phone's state is loaded once before
 * the shell starts, and Android sends every later change as an event.
 *
 * Tokens stay native: the calls that would hand them over do nothing.
 */
import { hostHas, invokeHost, loopbackHost } from './host';
import type { AndroidSoundBridge } from './android-sounds';
import type { MobileServiceStatus, NotificationPreferences } from './mobile';

export const ANDROID_STATE_EVENT = 'workfort:android-state';
/** Google Play has downloaded an update. Its detail is a {@link StoreUpdateState}. */
export const STORE_UPDATE_EVENT = 'workfort:store-update';
const READ_TIMEOUT_MS = 3000;

interface AndroidState {
  status: Partial<MobileServiceStatus>;
  notificationPreferences: Partial<NotificationPreferences>;
  sudo: { open: number; notices: number };
  is24Hour: boolean;
  /** The build is for Google Play, which updates it. Older apps don't say. */
  storeUpdatesSupported?: boolean;
  /** Service → stamp of the sounds that Android has of it. */
  soundSources: Record<string, string>;
  pendingCallbackUrl?: string;
  pendingRoute?: string;
}

/** An update of the app in Google Play. */
export interface StoreUpdateState {
  supported: boolean;
  available?: boolean;
  /** It only waits for a restart of the app. */
  downloaded?: boolean;
  availableVersionCode?: number;
  error?: string;
}

let state: AndroidState | null = null;
let pendingCallbackUrl = '';
let pendingRoute = '';

const asObject = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

function accept(raw: unknown): void {
  const next = asObject(raw);
  if (!next || !asObject(next.status) || !asObject(next.sudo)) return;
  state = {
    soundSources: {}, notificationPreferences: {}, is24Hour: false, ...next,
  } as unknown as AndroidState;
}

/** Runs a command whose result nobody waits for. */
function tell(command: string, args: Record<string, unknown> = {}): void {
  invokeHost(command, args).catch((e) => console.warn(`${command} failed:`, e));
}

const bridge: NonNullable<Window['WorkFortAndroid']> & AndroidSoundBridge = {
  openCustomTab(url) {
    pendingCallbackUrl = ''; // of an earlier sign-in
    tell('android_open_custom_tab', { url });
  },

  startNotificationService() {},
  setNotificationAuth() {},
  stopNotificationService() {},

  getServiceStatus: () => JSON.stringify(state?.status ?? {}),
  getNotificationPreferences: () => JSON.stringify(state?.notificationPreferences ?? {}),
  setNotificationPreferences(json) {
    const preferences = JSON.parse(json) as NotificationPreferences;
    if (state) state.notificationPreferences = { ...state.notificationPreferences, ...preferences };
    // The answer also says whether alerts are held back right now.
    invokeHost('android_notification_preferences_set', { preferences })
      .then(accept)
      .catch((e) => console.warn('Notification settings not saved:', e));
    return JSON.stringify(state?.notificationPreferences ?? preferences);
  },
  dismissCriticalNotification: (service, sourceId) => tell('android_critical_dismiss', { service, sourceId }),
  requestBatteryOptimizationExemption: () => tell('android_battery_exemption'),
  requestNotificationPermission: () => tell('android_notification_permission'),
  retryPushDisconnect: () => tell('android_push_retry'),

  setSystemBarTheme: (dark) => tell('android_system_bars', { dark }),
  is24HourFormat: () => state?.is24Hour ?? false,
  setBackInterceptEnabled: (enabled) => tell('android_back_intercept', { enabled }),

  consumePendingCallbackUrl() {
    const url = pendingCallbackUrl;
    pendingCallbackUrl = '';
    return url;
  },
  consumePendingRoute() {
    const route = pendingRoute;
    pendingRoute = '';
    return route;
  },

  getSudoSummary: () => JSON.stringify(state?.sudo ?? { open: 0, notices: 0 }),
  openSudoApprovals: (view) => tell('android_sudo_open', { view }),

  getNotificationSoundSource: (service) => state?.soundSources[service] ?? '',
  setNotificationSounds(service, json) {
    const sounds = JSON.parse(json) as { source?: string };
    if (state) state.soundSources[service] = sounds.source ?? '';
    invokeHost<boolean>('android_sounds_set', { service, sounds })
      .catch(() => false)
      // Not stored: the next sync sends them again.
      .then((ok) => { if (!ok && state) delete state.soundSources[service]; });
    return true;
  },
  setNotificationSoundMode: (service, mode) => tell('android_sound_mode', { service, mode }),
  retainNotificationSoundServices: (json) => tell('android_sounds_retain', { services: JSON.parse(json) as string[] }),
};

/** Whether Google Play updates this app: only in its own builds. */
export const storeUpdatesSupported = (): boolean =>
  state?.storeUpdatesSupported === true && hostHas('android_store_update_check');

/** Asks Google Play for an update. */
export const checkStoreUpdate = (): Promise<StoreUpdateState> => invokeHost<StoreUpdateState>('android_store_update_check');

/** Updates, or restarts into the update that is downloaded. With `listing` it opens the app's page in Google Play. */
export const openStoreUpdate = (listing = false): void => tell('android_store_update_open', { listing });

/**
 * Sets `window.WorkFortAndroid` in the Android app's loopback host. Await it before
 * any module of the shell loads. Does nothing anywhere else.
 */
export async function loadAndroidHost(): Promise<void> {
  if (loopbackHost()?.info.platform !== 'android' || !hostHas('android_state') || window.WorkFortAndroid) return;
  // Android sends events as soon as it has answered, so listen first. What comes
  // before the shell listens waits here, as on a cold start.
  window.addEventListener(ANDROID_STATE_EVENT, (e) => accept((e as CustomEvent).detail));
  window.addEventListener('workfort:sudo-approvals', (e) => {
    const sudo = asObject((e as CustomEvent).detail);
    if (sudo && state) state.sudo = sudo as unknown as AndroidState['sudo'];
  });
  window.addEventListener('workfort:hour-cycle', (e) => {
    const is24 = asObject((e as CustomEvent).detail)?.is24Hour;
    if (state && typeof is24 === 'boolean') state.is24Hour = is24;
  });
  window.addEventListener('workfort:oidc-callback', (e) => {
    const { detail } = e as CustomEvent<unknown>;
    if (typeof detail === 'string') pendingCallbackUrl = detail;
  });
  window.addEventListener('workfort:open-route', (e) => {
    const { detail } = e as CustomEvent<unknown>;
    if (typeof detail === 'string') pendingRoute = detail;
  });
  const first = await Promise.race([
    invokeHost<AndroidState>('android_state').catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), READ_TIMEOUT_MS)),
  ]);
  if (!first) console.error('The state of the phone could not be loaded');
  accept(first ?? { status: {}, sudo: { open: 0, notices: 0 } });
  pendingCallbackUrl ||= first?.pendingCallbackUrl ?? '';
  pendingRoute ||= first?.pendingRoute ?? '';
  window.WorkFortAndroid = bridge;
}
