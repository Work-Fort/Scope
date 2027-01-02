import { createSyncSignal } from '../lib/sync-signal';
import { shellStorageSignedIn } from '../lib/shell-storage';
import { fetchServices, fetchFortTheme, checkSession, isAdminRole, toServiceInfos, type ServiceInfo, type Conflict, type ServicesResponse, type FortInfo } from '../lib/api';
import { isRemoteLoaded, registerNewRemotes } from '../lib/remotes';
import { decodeServiceEntries } from '../lib/wire';
import { addBanner, removeBanner, banners } from './banners';
import { addToast, dismissToast } from './toasts';
import { applyMaintenanceNotices, clearMaintenanceNotices, requestMaintenanceNotices } from './maintenance-notices';
import { clearServiceBadges, replaceServiceBadges, setServiceBadge } from './service-badges';
import { setFortTheme } from './theme-knobs';
import { addNotification, applyNotificationsRead, fetchNotifications, isUrgencySuppressed, setBellFort } from './notifications';
import { alertNewNotification } from '../lib/desktop-bridge';
import { registerLinkServices } from '../lib/deep-link';
import { playNotificationSound, registerSoundSources } from '../lib/notification-sounds';
import { withFort } from '../lib/forts';
import { applyFortIcon, forgetFortIcon } from '../lib/fort-icon';
import { registerPreferenceSources } from '../lib/preferences';
import { installAndroidSoundModeSync, syncAndroidNotificationSounds } from '../lib/android-sounds';
import {
  checkOidcSession,
  getMobileServiceCredentials,
  isAndroid,
  isNativeApp,
  isDesktopApp,
  startAndroidNotifications,
  setAndroidNotificationAuth,
  installAndroidNotificationAuthRefresh,
} from '../lib/mobile';

const LOCAL_POLL_INTERVAL = 30_000;
const PYLON_POLL_INTERVAL = 120_000;
const WS_RECONNECT_DELAY = 5_000;
/** Between looks for a new session once `/ws/shell` closed because the old one ended. */
const WS_SIGNED_OUT_DELAY = 30_000;

const serviceListeners = new Set<() => void>();

/** Notifies `subscribeServices` listeners; a throwing listener does not stop the others. */
function notifyServiceListeners(): void {
  for (const cb of [...serviceListeners]) {
    try {
      cb();
    } catch (err) {
      console.error(err);
    }
  }
}

/** Wraps a store setter so every write notifies `subscribeServices` listeners. */
function notifying<T>(set: (next: T | ((prev: T) => T)) => T): (next: T | ((prev: T) => T)) => T {
  return (next) => {
    const value = set(next);
    notifyServiceListeners();
    return value;
  };
}

/**
 * Registers a non-reactive listener fired whenever the service list, current
 * fort or session role is written (fort switch, poll/WebSocket updates, sign-in).
 * Returns an unsubscribe function.
 */
export function subscribeServices(cb: () => void): () => void {
  if (typeof cb !== 'function') return () => {};
  serviceListeners.add(cb);
  return () => {
    serviceListeners.delete(cb);
  };
}

const [serviceList, setServiceListRaw] = createSyncSignal<ServiceInfo[]>([]);
const setServiceList = notifying(setServiceListRaw);
const [conflictList, setConflictList] = createSyncSignal<Conflict[]>([]);
const [currentFort, setCurrentFortRaw] = createSyncSignal('');
const setCurrentFort = notifying(setCurrentFortRaw);
const [setupMode, setSetupMode] = createSyncSignal(false);
const [fortInfo, setFortInfo] = createSyncSignal<FortInfo | null>(null);
const [passportUrl, setPassportUrl] = createSyncSignal<string | null>(null);
/** Addresses that the fort's own pages and services use, as far as the shell knows them. */
export const fortAddresses = (): Array<string | null | undefined> =>
  [fortInfo()?.pylon, passportUrl(), ...serviceList().map((s) => s.base_url)];
export const isPylonFort = () => !!fortInfo()?.pylon;
/** Whether the fort is a local one; false while its info isn't known. */
export const isLocalFort = () => fortInfo()?.local === true;

registerSoundSources({
  fort: () => currentFort(),
  services: () => serviceList(),
  suppressed: isUrgencySuppressed,
});

registerLinkServices(() => serviceList());

// Android: keep the native per-app sound channels in step with the catalog.
if (isAndroid()) {
  installAndroidSoundModeSync();
  let soundSyncTimer: ReturnType<typeof setTimeout> | null = null;
  serviceListeners.add(() => {
    if (soundSyncTimer) clearTimeout(soundSyncTimer);
    soundSyncTimer = setTimeout(() => {
      soundSyncTimer = null;
      if (currentFort()) void syncAndroidNotificationSounds(serviceList());
    }, 1000);
  });
}
export const getPassportUrl = passportUrl;


// Auth state: starts true (assume unauthenticated), cleared after
// successful sign-in or if a BFF-protected probe succeeds.
const [needsAuth, setNeedsAuthRaw] = createSyncSignal(true);
// Notifies too: synced preferences hydrate from Hive once signed in.
const setNeedsAuth = notifying(setNeedsAuthRaw);

// Gate: false until initial session check finishes (prevents sign-in form flash).
const [sessionChecked, setSessionChecked] = createSyncSignal(false);
const [sessionRole, setSessionRoleRaw] = createSyncSignal<string | null>(null);
const setSessionRole = notifying(setSessionRoleRaw);

/** Called by the sign-in/setup forms after successful authentication. */
export function clearAuthRequired(): void {
  setNeedsAuth(false);
}

/** Last known `connected` state: fort -> service name -> connected. */
const prevConnected = new Map<string, Map<string, boolean>>();
/** Toast of each open disconnect notice: fort -> service name -> toast id. */
const disconnectToasts = new Map<string, Map<string, string>>();
let prevVersions = new Map<string, string>();

const disconnectBannerKey = (fort: string, service: string) => `disconnected:${fort}:${service}`;

/** Opens the disconnect notice (toast and banner) of a service, replacing an open one. */
function showDisconnectNotice(fort: string, svc: ServiceInfo): void {
  clearDisconnectNotice(fort, svc.name);
  let open = disconnectToasts.get(fort);
  if (!open) disconnectToasts.set(fort, (open = new Map()));
  open.set(svc.name, addToast('error', `${svc.label} disconnected`, { sticky: true }));
  addBanner(
    disconnectBannerKey(fort, svc.name),
    'warning',
    `${svc.label} is not responding`,
    `Service "${svc.name}" is unreachable. This page will update when it recovers.`,
    'system',
  );
}

/** Closes the disconnect notice of a service, if one is open. */
function clearDisconnectNotice(fort: string, service: string): void {
  const open = disconnectToasts.get(fort);
  const toast = open?.get(service);
  if (!open || toast === undefined) return;
  dismissToast(toast);
  removeBanner(disconnectBannerKey(fort, service));
  open.delete(service);
}

/** Closes every disconnect notice and forgets the connection states they came from. */
function resetConnectionTracking(): void {
  for (const [fort, open] of disconnectToasts) {
    for (const service of [...open.keys()]) clearDisconnectNotice(fort, service);
  }
  disconnectToasts.clear();
  prevConnected.clear();
}

function handleServiceUpdate(services: ServiceInfo[], fort: string = currentFort()): void {
  const prev = prevConnected.get(fort);
  const next = new Map(services.map((svc) => [svc.name, svc.connected]));
  prevConnected.set(fort, next);

  // Services that recovered, or left the catalog.
  for (const name of [...(disconnectToasts.get(fort)?.keys() ?? [])]) {
    if (next.get(name) !== false) clearDisconnectNotice(fort, name);
  }

  for (const svc of services) {
    const was = prev?.get(svc.name);
    // A hosted service stops and starts with its VM: that is its project's
    // business, not an outage of the fort, and there can be hundreds.
    if (was === undefined || was === svc.connected || svc.project_id) continue;
    if (svc.connected) addToast('success', `${svc.label} reconnected`);
    else showDisconnectNotice(fort, svc);
  }

  for (const svc of services) {
    const stamp = svc.ui_hash?.trim() || svc.version?.trim();
    if (stamp) {
      const prevStamp = prevVersions.get(svc.name);
      if (prevStamp !== undefined && prevStamp !== stamp && isRemoteLoaded(svc.name)) {
        window.dispatchEvent(
          new CustomEvent('workfort:update-available', {
            detail: {
              service: svc.name,
              label: svc.label,
              version: svc.version,
              ui_hash: svc.ui_hash,
            },
          }),
        );
      }
      prevVersions.set(svc.name, stamp);
    }
  }

  setServiceList(services);

  const authSvc = services.find((s) => s.name === 'auth');
  setSetupMode(authSvc?.setup_mode === true);

  if (authSvc?.setup_mode) {
    setNeedsAuth(false);
  }
}

function handlePollResult(res: ServicesResponse): void {
  if (res.passport_url) setPassportUrl(res.passport_url);
  setConflictList(res.conflicts ?? []);

  const activeConflictKeys = new Set((res.conflicts ?? []).map((c) => `conflict:${c.name}`));
  for (const conflict of res.conflicts ?? []) {
    addBanner(
      `conflict:${conflict.name}`,
      'error',
      `Service conflict: "${conflict.name}"`,
      `${conflict.reason}\nURL: ${conflict.url}`,
      'system',
    );
  }
  for (const b of banners()) {
    if (b.key.startsWith('conflict:') && !activeConflictKeys.has(b.key)) {
      removeBanner(b.key);
    }
  }

  const services = toServiceInfos(res.services);

  registerNewRemotes(res.fort, services, isLocalFort());
  if (res.fort) setCurrentFort(res.fort);
  applyFortIcon(res.fort, res.fort_icon);
  handleServiceUpdate(services, res.fort);
}

/** Fetches the fort's services, with the caller's own hosted services and notices, and applies them. */
async function loadServices(fort: string): Promise<void> {
  const notices = requestMaintenanceNotices(fort);
  const res = await fetchServices(fort);
  handlePollResult(res);
  applyMaintenanceNotices(notices, res.maintenance_notices ?? []);
}

// --- Shell WebSocket ---

let shellWs: WebSocket | null = null;
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let wsActiveFort: string | null = null;

/** Applies one `/ws/shell` frame to the shell stores. Exported for tests. */
export function handleShellWsMessage(fort: string, msg: any): void {
  switch (msg?.type) {
    case 'services_changed': {
      // `data` is a list of `workfort.pylon.v1.ServiceEntry` (snake_case ProtoJSON).
      const pushed = toServiceInfos(decodeServiceEntries(msg.data));
      // scope-server pushes one list to everybody, so without the hosted
      // services, which are the caller's own: keep those of the last fetch.
      const services = msg.fort_wide === true
        ? [...pushed, ...serviceList().filter((s) => s.project_id && !pushed.some((p) => p.name === s.name))]
        : pushed;
      registerNewRemotes(fort, services, isLocalFort());
      handleServiceUpdate(services, fort);
      applyFortIcon(fort, msg.fort_icon, true);
      break;
    }
    // `workfort.pylon.v1.FortIconUpdated`, should Pylon's own event be passed on.
    case 'fort_icon.updated':
      applyFortIcon(fort, { sha256: msg.data?.sha256, sizes: msg.data?.sizes }, true);
      break;
    case 'notification':
      addNotification(msg.data);
      // Android's notification service plays by itself.
      if (isDesktopApp()) {
        alertNewNotification(msg.data);
      } else if (!isAndroid() && typeof msg.data?.service === 'string') {
        void playNotificationSound({
          service: msg.data.service,
          sound: msg.data.sound,
          urgency: msg.data.urgency,
        }).catch(() => {});
      }
      break;
    case 'notifications_read':
      applyNotificationsRead(msg.data ?? {});
      break;
    case 'service_badges':
      replaceServiceBadges(msg.data);
      break;
    case 'service_badge':
      setServiceBadge(msg.data?.service, msg.data?.count);
      break;
  }
}

function connectShellWs(fort: string): void {
  if (shellWs) {
    shellWs.onclose = null;
    shellWs.close();
  }

  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${protocol}//${window.location.host}${withFort('/ws/shell', fort)}`;

  shellWs = new WebSocket(wsUrl);

  shellWs.onmessage = (event) => {
    try {
      handleShellWsMessage(fort, JSON.parse(event.data));
    } catch {
      // Ignore malformed messages.
    }
  };

  shellWs.onclose = () => {
    shellWs = null;
    if (wsActiveFort === fort) {
      wsReconnectTimer = setTimeout(() => void reconnectShellWs(fort), WS_RECONNECT_DELAY);
    }
  };

  shellWs.onerror = () => {
    // onclose fires after onerror, reconnect handled there.
  };
}

/**
 * Connects again after the socket closed. scope-server closes it when the session
 * ends and refuses a new one without a session, which browsers log as an error
 * each time: so ask first, and wait quietly while there is none.
 */
async function reconnectShellWs(fort: string): Promise<void> {
  if (!isNativeApp()) {
    const session = await checkSession(fort);
    if (wsActiveFort !== fort) return;
    if (!session.authenticated) {
      forgetFortIcon(fort);
      clearMaintenanceNotices();
      wsReconnectTimer = setTimeout(() => void reconnectShellWs(fort), WS_SIGNED_OUT_DELAY);
      return;
    }
    // What arrived in between, or the bell of the user who signed in since.
    fetchNotifications().catch(() => {});
  }
  // The notices too, which the socket doesn't bring.
  loadServices(fort).catch(() => {});
  connectShellWs(fort);
}

/** Loads the notifications and connects the shell WebSocket for live updates. */
function startLiveUpdates(fort: string): void {
  if (activeFort !== fort) return;
  fetchNotifications().catch(() => {});
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  wsActiveFort = fort;
  connectShellWs(fort);
}

function disconnectShellWs(): void {
  wsActiveFort = null;
  if (wsReconnectTimer) {
    clearTimeout(wsReconnectTimer);
    wsReconnectTimer = null;
  }
  if (shellWs) {
    shellWs.onclose = null;
    shellWs.close();
    shellWs = null;
  }
}

// --- Polling (fallback for initial load + conflict detection) ---

let intervalId: ReturnType<typeof setInterval> | null = null;
let activeFort: string | null = null;

export function startPolling(fort: string, info?: FortInfo): void {
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }
  // If fort changed, reset state.
  if (activeFort !== fort) {
    stopPolling();
    // Never let the previous fort's theme or info leak into this one.
    setFortTheme(null);
    setFortInfo(null);
    prevVersions = new Map();
    setServiceList([]);
    setConflictList([]);
    setNeedsAuth(true);
    setSessionChecked(false);
    setSessionRole(null);
    clearServiceBadges();
  }
  activeFort = fort;
  // Also for the same fort: this runs after a sign-in, maybe as somebody else.
  clearMaintenanceNotices();
  setBellFort(fort);
  if (info) setFortInfo(info);
  // After the reset above, the same fort keeps its info when none is given.
  const current = info ?? fortInfo();
  const pylon = !!current?.pylon;
  // Pylon forts poll slowly as `/ws/shell` pushes their service changes; a
  // direct fort (OIDC session) has no such push and keeps the fast poll.
  const pollInterval = current?.pylon && !current.direct ? PYLON_POLL_INTERVAL : LOCAL_POLL_INTERVAL;

  if (pylon) loadFortTheme(fort);

  // Initial HTTP fetch for services + conflicts
  loadServices(fort).then(() => {
    // Probe for existing session if not in setup mode.
    if (!setupMode()) {
      checkSession(fort).then(async (session) => {
        if (session.authenticated && isNativeApp()) {
          const checked = await checkOidcSession(fort).catch(() => ({
            authenticated: true,
            identity: undefined,
          }));
          if (checked.authenticated) {
            const role = checked.identity?.role ?? session.role ?? null;
            setSessionRole(role);
            setNeedsAuth(false);
            if (isAdminRole(role)) {
              loadServices(fort).catch(() => {});
            }
            if (isAndroid()) {
              const creds = await getMobileServiceCredentials(fort).catch(() => null);
              if (creds) {
                startAndroidNotifications(creds.server_url, creds.session_token, creds.fort_name);
                setAndroidNotificationAuth(creds);
                installAndroidNotificationAuthRefresh(fort);
              }
            }
          } else {
            forgetFortIcon(fort);
            setSessionRole(null);
          }
        } else if (session.authenticated) {
          // Also for a session that began in another tab.
          if (!(await shellStorageSignedIn())) return;
          const role = session.role ?? null;
          setSessionRole(role);
          setNeedsAuth(false);
          if (isAdminRole(role)) {
            loadServices(fort).catch(() => {});
          }
          startLiveUpdates(fort);
        } else {
          forgetFortIcon(fort);
          setSessionRole(null);
        }
        setSessionChecked(true);
      }).catch(() => {
        setSessionRole(null);
        setSessionChecked(true);
      });
    } else {
      setSessionChecked(true);
    }
  }).catch((err) => {
    console.error(err);
    setSessionChecked(true);
  });

  // The apps keep these themselves. scope-server gives them to a signed-in user
  // only, so in the browser they start with the session (above, also after sign-in).
  if (isNativeApp() || isAndroid()) startLiveUpdates(fort);

  // Keep HTTP polling at a slower interval as fallback for conflict detection
  intervalId = setInterval(() => {
    loadServices(fort).catch(console.error);
  }, pollInterval);
}

let themeRequest = 0;

/** Fetches the fort's theme and applies it, unless another fort was picked meanwhile. */
function loadFortTheme(fort: string): void {
  const request = ++themeRequest;
  fetchFortTheme(fort).then((theme) => {
    if (request === themeRequest && activeFort === fort) setFortTheme(theme);
  });
}

/**
 * Fetches the fort's services now (after the App Store registered, changed or
 * removed one), so the launcher shows the change without waiting for a poll.
 */
export async function refreshServices(fort: string = activeFort ?? currentFort()): Promise<void> {
  if (!fort) return;
  await loadServices(fort);
}

export function stopPolling(): void {
  if (intervalId) {
    clearInterval(intervalId);
    intervalId = null;
  }
  activeFort = null;
  clearMaintenanceNotices();
  disconnectShellWs();
  resetConnectionTracking();
}

export const services = () =>
  serviceList().filter((s) => !s.admin_only || isAdminRole(sessionRole()));
export const conflicts = conflictList;
export const fortName = currentFort;
export const isSetupMode = setupMode;
export function clearSetupMode(): void { setSetupMode(false); }
export const isAuthRequired = needsAuth;
export const isSessionChecked = sessionChecked;
export const currentSessionRole = sessionRole;
export const isAdminSession = () => isAdminRole(sessionRole());

// `window.__WORKFORT_PREFERENCES__` follows the fort, its Hive and the session.
registerPreferenceSources({
  fort: () => currentFort(),
  services: () => services(),
  authenticated: () => !needsAuth(),
  subscribe: subscribeServices,
});
