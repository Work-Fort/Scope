import {
  hostHas,
  invokeHost,
  isNativeApp,
  loopbackHost,
  takePendingCallbackUrl,
  takePendingRoute,
} from './host';
import { forgetFortIcon } from './fort-icon';
import { clearFortLocation } from './last-location';
import { takeCarriedRoute } from './forts';
import { endOutboxes } from './outbox';
import { confirmUnsent } from '../stores/unsent';

export { hostHas, isNativeApp };

export interface OidcSessionView {
  fort_name: string;
  server_url: string;
  pylon_url?: string | null;
  issuer_url: string;
  client_id: string;
  redirect_uri: string;
  has_session: boolean;
  expires_at?: string | null;
  identity?: {
    id?: string;
    username?: string;
    display_name?: string;
    type?: string;
    role?: string;
    groups?: string[];
  } | null;
  last_notification_id: number;
}

/** A fort service Android keeps a notification stream open to (besides Sharkfin). */
export interface MobileNotificationService {
  name: string;
  base_url: string;
  notification_path: string;
}

export interface MobileServiceCredentials {
  fort_name: string;
  server_url: string;
  session_token: string;
  last_notification_id: number;
  /** The fort's OIDC access token for the non-Sharkfin notification streams. */
  oidc_token?: string | null;
  notification_services?: MobileNotificationService[];
}

export interface CompleteOidcResponse {
  fort_name: string;
  server_url: string;
  session_token: string;
  notification_url?: string | null;
  expires_at?: string | null;
  identity?: OidcSessionView['identity'];
  last_notification_id: number;
}

export interface FortDiscovery {
  fort?: string | null;
  oidc: {
    issuer_url: string;
    client_id: string;
    scopes: string[];
  };
}

export interface MobileServiceStatus {
  isAndroid: boolean;
  running: boolean;
  connected: boolean;
  lastNotificationId: number;
  lastError: string | null;
  batteryOptimizationIgnored: boolean;
  notificationsGranted: boolean;
  /** The build can get push messages through Google: only Google Play's. Older apps don't say. */
  pushAvailable?: boolean;
  /** The user wants no push messages, only the app's own connection to the fort. */
  directNotifications?: boolean;
  /** The push relay or a fort still has to be told that this phone is signed out there. */
  pushDisconnecting?: boolean;
  /** The service stays in the background, with its lasting notification. */
  persistent?: boolean;
  /**
   * What each signed-in fort can wake this phone for while the app is closed; empty in builds without
   * push. `approvals` is also true for a fort without Flow.
   */
  pushCoverage?: { fort: string; label: string; main: boolean; chat: boolean; approvals: boolean }[];
  muted?: boolean;
  quietHoursEnabled?: boolean;
  suppressedNow?: boolean;
  suppressionReason?: 'muted' | 'quiet_hours' | null;
}

export interface NotificationPreferences {
  muted: boolean;
  quietHoursEnabled: boolean;
  quietStart: string;
  quietEnd: string;
  /** Critical notifications also alert while `muted` is on. */
  criticalWhileMuted: boolean;
  /** Seconds between repeats of an unread critical alert (steps of 30); 0 is off. */
  criticalRepeatSeconds: number;
  /** Android: blink the camera light with critical alerts. */
  criticalFlash: boolean;
  /** Android, Google Play builds: connect to the fort directly, without Google push or the WorkFort relay. */
  directNotifications: boolean;
  suppressedNow?: boolean;
  suppressionReason?: 'muted' | 'quiet_hours' | null;
}

interface WorkFortAndroidBridge {
  openCustomTab(url: string): void;
  startNotificationService(serverUrl: string, sessionToken: string, fortName: string): void;
  /** OIDC access token + JSON array of {@link MobileNotificationService} for the other streams. */
  setNotificationAuth?(oidcToken: string, servicesJson: string): void;
  stopNotificationService(): void;
  getServiceStatus(): string;
  getNotificationPreferences?(): string;
  setNotificationPreferences?(json: string): string;
  /** A critical notification (service, upstream message id) was read in the shell: stop alerting for it. */
  dismissCriticalNotification?(service: string, sourceId: string): void;
  requestBatteryOptimizationExemption(): void;
  requestNotificationPermission(): void;
  /** Tries now what `pushDisconnecting` waits for. */
  retryPushDisconnect?(): void;
  setSystemBarTheme(isDark: boolean): void;
  is24HourFormat?(): boolean;
  consumePendingCallbackUrl(): string;
  consumePendingRoute(): string;
  /**
   * While on, Android Back is sent to the page as `workfort:android-back`
   * instead of navigating the WebView (`mobile-back.ts`).
   */
  setBackInterceptEnabled?(enabled: boolean): void;
  /** How many `sudo` requests are open, as JSON. What they are only the approval window learns. */
  getSudoSummary?(): string;
  /** Opens the approval window: `list`, `device` or `jobs`. */
  openSudoApprovals?(view: string): void;
}

export type ProviderSignInResult =
  | { status: 'delivered' }
  | { status: 'cancelled' }
  | { status: 'failed'; reason: string };

/** Documented in `docs/frontend/provider-sign-in.md`. */
export interface WorkFortProviderSignIn {
  /** Providers that this version of the app can sign in to. */
  readonly providers: readonly string[];
  /**
   * Signs an account in and delivers the result, encrypted, through Hive.
   * Never rejects. Starting again cancels a sign-in that is still running.
   */
  start(params: { provider: string; account: string }): Promise<ProviderSignInResult>;
  cancel(): Promise<void>;
}

/** An offset that applies from `fromUtcMs` until the next entry. */
export interface TimeZoneOffset {
  fromUtcMs: number;
  /** Local time minus UTC (UTC-6 is -360): the opposite sign to `getTimezoneOffset()`. */
  offsetMinutes: number;
}

declare global {
  interface Window {
    WorkFortAndroid?: WorkFortAndroidBridge;
    __WORKFORT_HOUR_CYCLE__?: 'h23' | 'h12';
    __WORKFORT_TIME_ZONE__?: string;
    /**
     * The system's UTC offsets over time, oldest first. Set and cleared together
     * with `__WORKFORT_TIME_ZONE__`; see `time-zone.ts`.
     */
    __WORKFORT_TIME_ZONE_OFFSETS__?: TimeZoneOffset[];
    /**
     * Signs an agent account in to a model provider (ChatGPT). Set before any
     * service UI loads, and only in the desktop app.
     */
    __WORKFORT_PROVIDER_SIGNIN__?: WorkFortProviderSignIn;
    /**
     * Encrypts text to an age public key (see `seal.ts`). Set before any
     * service UI loads, in the browser, the desktop app and Android.
     */
    __WORKFORT_SEAL__?: import('./seal').WorkFortSeal;
  }
}

/** The Android app with its native bridge (`WorkFortAndroid`): notifications, sounds, system bars. */
export function isAndroid(): boolean {
  return typeof window !== 'undefined' && Boolean(window.WorkFortAndroid);
}

/** Whether this Android build can get push messages through Google, which the user may turn off. */
export function androidPushAvailable(): boolean {
  return isAndroid() && getMobileServiceStatus()?.pushAvailable === true;
}

/** Any Android app, also one whose host has no `WorkFortAndroid`. */
export function isAndroidApp(): boolean {
  return isAndroid() || loopbackHost()?.info.platform === 'android';
}

/** The desktop app. */
export function isDesktopApp(): boolean {
  return loopbackHost()?.info.platform === 'desktop';
}

/** Desktop tray preferences. */
export interface DesktopPrefs {
  /** Closing the window hides it to the tray instead of quitting. */
  close_to_tray: boolean;
  /** Started with `--background` (e.g. by `workfort.service`): closing always hides. */
  background: boolean;
  /** The tray icon exists; without one closing always quits. */
  tray: boolean;
}

/** Emitted when the tray menu's "Open Settings…" is chosen. */
export const DESKTOP_OPEN_SETTINGS_EVENT = 'workfort://open-settings';

export async function getDesktopPrefs(): Promise<DesktopPrefs | null> {
  if (!isDesktopApp()) return null;
  return invokeHost<DesktopPrefs>('desktop_prefs_get');
}

export async function setCloseToTray(closeToTray: boolean): Promise<void> {
  if (!isDesktopApp()) return;
  await invokeHost<void>('desktop_prefs_set', { closeToTray });
}

/** Path of the desktop app's log file; null elsewhere or when there is none. */
export async function getLogFile(): Promise<string | null> {
  if (!isDesktopApp()) return null;
  return invokeHost<string | null>('get_log_file');
}

/** A Nexus lease on a bridged device (`device_bridge`). */
export interface DeviceBridgeLease {
  lease_id: string;
  lessee: string;
  vm_id?: string;
  job_id?: string;
  leased_at?: string;
  /** When it ends by itself (RFC 3339). */
  expires_at?: string;
  /** The device's owner, when they lent it. */
  lent_by?: string;
  /** It has no end of its own. With neither this nor `expires_at` the end is unknown. */
  until_revoked?: boolean;
  /** Lent to containers on this computer, not through Nexus. */
  local?: boolean;
}

/** What the user chose for an isolated browser. */
export interface BrowserAccess {
  /** The websites it may open. */
  origins: string[];
  /** It may open every website. */
  allow_any_origin: boolean;
  term: 'session' | 'until' | 'until_revoked';
  /** With `until` (RFC 3339). */
  expires_at?: string;
}

/** A phone (`adb`), serial port (`serial`), browser (`browser`) or shell (`shell`) that the desktop device bridge sees. */
export interface DeviceBridgeDevice {
  local_id: string;
  kind: string;
  serial: string;
  label: string;
  /** Its own switch, whether its kind is on or not; a browser's is off while `browsers_enabled` is. */
  enabled: boolean;
  /** `serial` is made up and ends with this session: nothing may be stored under it. */
  session_only?: boolean;
  /** Only an isolated browser has it. */
  browser?: BrowserAccess;
  /** Of a shared tab, if its browser has told it. */
  page_title?: string;
  /** The website of that page, if it has one. */
  page_origin?: string;
  /**
   * Why a shell can't be used: the account of all shells doesn't work, this shell doesn't
   * exist for that account, or it did not start the last time.
   */
  problem?: 'not_available' | 'not_with_account' | 'no_start';
  /** Of a shell: who the user allowed in the app's window. Hive's list lets in nobody else. */
  recipients?: Array<{ kind: string; id: string }>;
  /** Nexus device id (`rdev_...`) once registered. */
  device_id: string | null;
  lease: DeviceBridgeLease | null;
  /** A stream to the device is open. */
  streaming: boolean;
  /** Why the device last could not be used, as a sentence; cleared once it answers. */
  last_error: string | null;
  /** Another program on this computer holds the device; `last_error` says so. */
  busy: boolean;
}

export type DeviceBridgeConnection =
  | 'disabled'
  | 'no_session'
  | 'no_nexus'
  | 'connecting'
  | 'connected'
  | 'offline';

/**
 * Whom agents' commands run as: an account of its own, the user's while that can't approve
 * sudo, or the user's always.
 */
export type ShellAccount = 'separate' | 'own_unless_approver' | 'own';

/** What the user can choose from, for all shells of this computer. */
export interface ShellState {
  /** The chosen one. */
  account: ShellAccount | '';
  /** Used when the user turns shells on without having chosen. `''`: they have to choose. */
  default: ShellAccount | '';
  /** Those that can be chosen now. */
  allowed: ShellAccount[];
  separate: 'ready' | 'not_set_up' | 'not_answering' | 'unsafe';
  /** Whether the user's own account can approve sudo. */
  approver: 'yes' | 'no' | 'unknown';
  /** Sets up the separate account. */
  install_command: string;
  windows: boolean;
}

/** Desktop device bridge status (`get_device_bridge_status`). */
export interface DeviceBridgeStatus {
  /** Phones or serial ports are on. */
  enabled: boolean;
  phones_enabled: boolean;
  serial_enabled: boolean;
  /** Turning on or making a browser turns this on. */
  browsers_enabled: boolean;
  shells_enabled?: boolean;
  /** Absent where the app can't share shells. */
  shells?: ShellState;
  /** On this system the app shares nothing else. */
  shells_only?: boolean;
  connection: DeviceBridgeConnection;
  error: string | null;
  devices: DeviceBridgeDevice[];
  /** The fort that the phones are shared with, by its key and name. The app may show another one. */
  fort?: string;
  fort_name?: string;
  /** Address of the single-host TCP bridge, when it listens. */
  local_listen: string | null;
}

/** Detail of `DESKTOP_OPEN_SETTINGS_EVENT` for who can use a shared device, by its local ID. */
export interface OpenDeviceAccess { device: string }

/** Emitted whenever the device bridge status changes. */
export const DEVICE_BRIDGE_STATUS_EVENT = 'workfort://device-bridge-status';

export async function getDeviceBridgeStatus(): Promise<DeviceBridgeStatus | null> {
  if (!isDesktopApp()) return null;
  return invokeHost<DeviceBridgeStatus>('get_device_bridge_status');
}

/**
 * Turns a kind of devices on or off, at once; resolves to the new status. On shares only
 * the devices whose own switch is on. Shells only go off.
 */
export const setDeviceKindEnabled = (kind: 'adb' | 'serial' | 'browser' | 'shell', enabled: boolean): Promise<DeviceBridgeStatus> =>
  invokeHost('set_device_kind_enabled', { kind, enabled });

/** Looks again at what the user can choose from. */
export const checkShellAccount = (): Promise<DeviceBridgeStatus> => invokeHost('check_shell_account');

/**
 * Opens the app's window (`src/shells`) to choose whom commands run as, and to turn shells on. This page
 * can only turn them off.
 */
export const openShellAccount = (): Promise<void> => invokeHost('open_shell_account');

/** Opens the app's window for who can use one shell, and to turn that on. */
export const openShellAccess = (localId: string): Promise<void> => invokeHost('open_shell_access', { localId });

/** Turns one phone, serial port or browser on or off, at once, or a shell off. Who may use it stays as it is. */
export const setDeviceSharingEnabled = (localId: string, enabled: boolean): Promise<DeviceBridgeStatus> =>
  invokeHost('set_device_sharing_enabled', { localId, enabled });

/** Only where the app can run a browser for agents. */
export const OPEN_NEW_BROWSER = 'new_browser_open';

/** Opens the app's window to set up a browser for agents (`src/new-browser`). */
export const openNewBrowser = (): Promise<void> => invokeHost(OPEN_NEW_BROWSER);

/** Only where the app can run a browser for agents. */
export const REMOVE_BROWSER = 'remove_browser';

/** Ends an isolated browser's permission, and closes it. */
export const removeBrowser = (localId: string): Promise<void> => invokeHost(REMOVE_BROWSER, { localId });

/** Only where the app can renew a fort's CA certificates (`docs/hardware-key.md`). */
export const CERTIFICATE_RENEWAL_IMPORT = 'certificate_renewal_import';

/** A Fort whose CA certificates this device can renew. */
export interface CertificateRenewal {
  /** The Fort's address. */
  fort: string;
  /** What the user calls the Fort. */
  name: string;
  issuer: string;
  /** From a file that the user imported, which counts instead of what the Fort says. */
  imported: boolean;
  /**
   * `installing`: the app waits for the end, and says so with `CERTIFICATE_RENEWAL_EVENT`. `stopped`: the install goes
   * on only if the user opens the renewal again, without a new signature. `lost`: it ended, and needs new signatures.
   */
  state: 'installing' | 'stopped' | 'lost' | '';
  /** When the install began, in Unix seconds. */
  installing_since?: number;
  /** When the first certificate ends, in Unix seconds. Absent until the app has verified it. */
  not_after?: number;
}

/** The list may have changed. Its payload is a `CertificateRenewalNews` or `null`. */
export const CERTIFICATE_RENEWAL_EVENT = 'workfort:certificate-renewal';

/** `signed`: the hardware key has nothing more to do. */
export interface CertificateRenewalNews {
  what: 'signed' | 'installed';
  /** When the first installed certificate ends, in Unix seconds. */
  not_after?: number;
}

/** What the app knows by itself. */
export const getCertificateRenewals = (): Promise<CertificateRenewal[]> => invokeHost('certificate_renewal_pins');

/** The same after the app has asked every Fort, which can take a while. */
export const discoverCertificateRenewals = (): Promise<CertificateRenewal[]> => invokeHost('certificate_renewal_discover');

/** The user chooses the file in the system's dialog and confirms it in a native window. `null`: they did not. */
export const importRenewalPins = (): Promise<CertificateRenewal[] | null> => invokeHost(CERTIFICATE_RENEWAL_IMPORT);

/** Opens the app's native windows for the renewal of the Fort at this address. */
export const openCertificateRenewal = (fort: string): Promise<void> => invokeHost('certificate_renewal_open', { fort });

/** What the tray menu tells the window about a phone. */
export type DeviceBridgeRequest = { action: 'failed'; message: string };

export const DEVICE_BRIDGE_REQUEST_EVENT = 'workfort://device-bridge-request';

/** Shares a phone with the containers on this computer, which reach it at `local_listen`, until that is stopped. */
export const shareDeviceLocally = (localId: string): Promise<void> =>
  invokeHost('lend_device_locally', { localId, untilRevoked: true });

export const takeBackLocalDevice = (localId: string): Promise<void> => invokeHost('take_back_local_device', { localId });

/** Ends the use of a device at once. */
export const takeBackDevice = (deviceId: string): Promise<void> => invokeHost('take_back_device', { deviceId });

/** Newest stable Scope release. */
export interface AppUpdateRelease {
  /** `v`-prefixed version, e.g. `v0.46.0`. */
  version: string;
  /** Release notes page on GitHub. */
  release_url: string;
  /** Installer for this platform, or the release page. */
  download_url: string;
  asset_name: string | null;
}

export type AppUpdatePlatform = 'linux' | 'macos' | 'windows';

/** How to update from a terminal on this machine, as the app found out. */
export interface AppUpdateCommand {
  /** e.g. `paru -S workfort`. */
  command: string;
  /** Names the distribution, e.g. `Run in a terminal (Omarchy):`. */
  caption: string;
}

/** The desktop update checker's state. */
export interface AppUpdateState {
  current_version: string;
  platform: AppUpdatePlatform;
  latest: AppUpdateRelease | null;
  /** `latest` is newer than this build. */
  update_available: boolean;
  /** Null or absent where no package manager is known to have WorkFort. */
  update_command?: AppUpdateCommand | null;
  /** The user dismissed the update card for `latest`. */
  dismissed: boolean;
  dismissed_version: string | null;
  checking: boolean;
  /** Last finished check, Unix milliseconds. */
  last_checked_at: number | null;
  /** Why the last check found nothing; never shown as an error. */
  last_error: 'offline' | 'rate_limited' | 'unavailable' | null;
}

/** Emitted with the new `AppUpdateState` whenever it changes. */
export const APP_UPDATE_EVENT = 'workfort://app-update';

export async function getAppUpdateState(): Promise<AppUpdateState | null> {
  if (!isDesktopApp()) return null;
  return invokeHost<AppUpdateState>('get_app_update_state');
}

export async function checkForAppUpdate(): Promise<AppUpdateState | null> {
  if (!isDesktopApp()) return null;
  return invokeHost<AppUpdateState>('check_for_app_update');
}

export async function dismissAppUpdate(version?: string): Promise<AppUpdateState | null> {
  if (!isDesktopApp()) return null;
  return invokeHost<AppUpdateState>('dismiss_app_update', { version: version ?? null });
}

// ── Updated on disk: desktop ───────────────────────────

/** Emitted with whether an updated WorkFort binary waits on disk. */
export const BINARY_UPDATED_EVENT = 'workfort://binary-updated';

export async function getBinaryUpdated(): Promise<boolean> {
  if (!isDesktopApp()) return false;
  return invokeHost<boolean>('get_binary_updated');
}

/** Exits and starts the updated binary; rejects when there is none. */
export async function restartWorkfort(): Promise<void> {
  if (!isDesktopApp()) return;
  await invokeHost<void>('restart_workfort');
}

// ── Downloads: desktop ─────────────────

export interface MediaDownload {
  id: number;
  /** Unknown until the server answered. */
  name: string | null;
  state: 'running' | 'finished' | 'failed' | 'cancelled';
  downloaded: number;
  total: number | null;
  /** Null while not measured yet, reconnecting or stalled. */
  bytes_per_sec: number | null;
  /** Where the file was saved, once finished. */
  path: string | null;
  /** Why it failed. */
  reason: string | null;
  retryable: boolean;
}

export interface MediaDownloads {
  /** Goes up with every change. */
  revision: number;
  /** Newest first. */
  downloads: MediaDownload[];
}

/** Emitted with the new `MediaDownloads` whenever a download changes. */
export const MEDIA_DOWNLOAD_EVENT = 'workfort://media-download';

/** True where the shell shows downloads. The browser and Android do it themselves. */
export const showsMediaDownloads = isDesktopApp;

export async function listMediaDownloads(): Promise<MediaDownloads | null> {
  if (!showsMediaDownloads()) return null;
  return invokeHost<MediaDownloads | null>('list_media_downloads');
}

/** Saves a service's file to Downloads, straight from the storage. */
export function startMediaDownload(url: string): void {
  const { pathname, search } = new URL(url);
  void invokeHost('start_media_download', { url: pathname + search }).catch(() => console.warn('Could not save a file'));
}

/** Each resolves to false when the download is no longer in a state for it. */
export const cancelMediaDownload = (id: number): Promise<boolean> => invokeHost('cancel_media_download', { id });
export const retryMediaDownload = (id: number): Promise<boolean> => invokeHost('retry_media_download', { id });
export const dismissMediaDownload = (id: number): Promise<boolean> => invokeHost('dismiss_media_download', { id });

/** Desktop only: shows a finished download in the file manager. Rejects with a text for the user. */
export const revealMediaDownload = (id: number): Promise<void> => invokeHost('reveal_media_download', { id });

// ── Local WorkFort stack & runtime updates ──────────

export type LocalStackComponentKind = 'service' | 'worker_runtime' | 'tools';

export interface LocalStackVersion {
  version: string | null;
  digest: string | null;
}

export interface LocalStackComponent {
  id: string;
  kind: LocalStackComponentKind;
  label: string;
  current: LocalStackVersion | null;
  target: LocalStackVersion;
  pending: boolean;
  reason?:
    | 'new_version'
    | 'new_image'
    | 'settings_changed'
    | 'missing'
    | 'not_downloaded'
    | 'new_updater'
    | 'last_update_failed';
}

export interface LocalStackWorker {
  name: string;
  work_item: string | null;
  image: string;
}

export interface LocalStackUpdates {
  initialized: boolean;
  pending: boolean;
  components: LocalStackComponent[];
  active_workers: LocalStackWorker[];
  channel: { applied: string[]; error: string | null };
  fingerprint: string | null;
  checked_at: string;
}

export interface LocalStackApplyOutcome {
  status: 'up_to_date' | 'needs_confirmation' | 'updated';
  updated: string[];
  warnings: string[];
  updates: LocalStackUpdates;
}

/** One `local://update-progress` event. */
export interface LocalStackProgress {
  step: 'check' | 'workers' | 'pull' | 'tools' | 'recreate' | 'health' | 'agents' | 'prune' | 'done' | string;
  service?: string;
  status: 'running' | 'done' | 'error' | 'waiting';
  message: string;
}

export const LOCAL_UPDATE_PROGRESS_EVENT = 'local://update-progress';

export async function getLocalStackUpdates(): Promise<LocalStackUpdates | null> {
  if (!isDesktopApp()) return null;
  return invokeHost<LocalStackUpdates>('get_local_stack_updates');
}

export async function applyLocalStackUpdates(allowActiveWorkers = false): Promise<LocalStackApplyOutcome | null> {
  if (!isDesktopApp()) return null;
  return invokeHost<LocalStackApplyOutcome>('apply_local_stack_updates', { allowActiveWorkers });
}

// ── Local WorkFort onboarding agent ──────────────

/** The Hive account, preset and model an agent runs with. Names, never secrets. */
export interface LocalAgentProfile {
  account: string;
  preset?: string;
  model?: string;
}

export interface LocalOnboardingAgent {
  agent_id: string;
  /** False when the agent was registered before. */
  created: boolean;
  status: 'waking' | 'already_running';
}

/**
 * Creates and wakes the onboarding agent of Local WorkFort; safe to repeat.
 * Without `profile` it uses the default of the local workers. Null outside the
 * desktop app; rejects when the agent could not be created or started.
 */
export async function localBootstrapOnboardingAgent(
  profile?: LocalAgentProfile,
): Promise<LocalOnboardingAgent | null> {
  if (!isDesktopApp()) return null;
  return invokeHost<LocalOnboardingAgent>('local_bootstrap_onboarding_agent', { profile: profile ?? null });
}

// ── Local WorkFort setup ──────────────────────────

export interface LocalEngineInfo {
  flavor: string;
  arch: string;
  mem_total: number;
  [key: string]: unknown;
}

export interface LocalPreflightReport {
  engine: LocalEngineInfo | null;
  engine_endpoint: string | null;
  arch_supported: boolean;
  resources: {
    mem_total_bytes: number;
    disk_free_bytes: number | null;
    concurrency_hint: number;
    warnings: string[];
  } | null;
  port_block: { base: number; size: number } | null;
  port_error: string | null;
  host_alias: string | null;
  initialized: boolean;
  /** Install guidance when no engine answered. */
  guidance: string | null;
}

export interface LocalServiceStatus {
  name: string;
  state: string;
  healthy: boolean;
  url: string | null;
}

/** What `local_status` shows of a sign-in keeper (`keepers` in `LocalStatus`). */
export interface LocalKeeperStatus {
  name: string;
  enabled: boolean;
  /** This install has the keeper's key. */
  has_key: boolean;
  /** Hive's account kinds it signs in; empty or absent when the app doesn't say. */
  kinds?: string[];
  state: string;
}

export interface LocalStatus {
  initialized: boolean;
  port_base: number | null;
  pylon_url: string | null;
  services: LocalServiceStatus[];
  /** Absent in answers of older apps. */
  keepers?: LocalKeeperStatus[];
}

/** One tool of a `local_download_tools` run. */
export interface LocalToolReport {
  name: string;
  state: string;
  ok: boolean;
  version?: string | null;
  recovery?: string | null;
}

/** The answer of `local_download_tools`: the call can succeed while one tool failed. */
export interface LocalToolsRun {
  exit_code: number;
  outcome: { ok: boolean; interrupted: boolean; network_problem: boolean; tools: LocalToolReport[] } | null;
  log_tail?: string | null;
}

/** One `local://boot-progress` event. */
export interface LocalBootProgress {
  step: string;
  service?: string;
  status: 'running' | 'done' | 'error';
  message: string;
}

export const LOCAL_BOOT_PROGRESS_EVENT = 'local://boot-progress';

export interface LocalNetworkConfig {
  http_proxy?: string | null;
  https_proxy?: string | null;
  proxy_username?: string | null;
  proxy_password?: string | null;
  no_proxy?: string | null;
  extra_ca_pem?: string | null;
}

/** What the app shows of the saved settings: never the user name or password. */
export interface LocalNetworkConfigView {
  http_proxy: string | null;
  https_proxy: string | null;
  has_credentials: boolean;
  no_proxy: string | null;
  extra_ca_pem: string | null;
  extra_ca_count: number;
}

export interface LocalApplyNetworkResult {
  config: LocalNetworkConfigView;
  pushed: { service: string; ok: boolean; error?: string }[];
}

export interface LocalLlmServer {
  kind: 'ollama' | 'llama_cpp' | 'vllm';
  port: number;
  models: string[];
  base_url: string;
  openai_base_url: string;
}

function desktopOnly<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isDesktopApp()) return Promise.reject(new Error('Local WorkFort needs the desktop app'));
  return invokeHost<T>(cmd, args);
}

export function localPreflight(engineEndpoint?: string): Promise<LocalPreflightReport> {
  return desktopOnly('local_preflight', { engineEndpoint: engineEndpoint ?? null });
}

export function localInit(params: { engineEndpoint: string; portBase: number }): Promise<unknown> {
  return desktopOnly('local_init', {
    engineEndpoint: params.engineEndpoint,
    portBase: params.portBase,
    userName: null,
    displayName: null,
    maxWorkers: null,
  });
}

export function localStart(): Promise<LocalStatus> {
  return desktopOnly('local_start');
}

export function localStatus(): Promise<LocalStatus> {
  return desktopOnly('local_status');
}

export interface LocalBrowser {
  id: string;
  name: string;
}

/** Whether Local WorkFort can open games, and where. */
export interface LocalGames {
  ready: boolean;
  port: number | null;
  /** Pylon's side of the port, which a game's route names. */
  listen_port: number;
  browsers: LocalBrowser[];
  /** An ID in `browsers`, or null when the default browser is another one. */
  default_browser: string | null;
}

export function localGames(): Promise<LocalGames> {
  return desktopOnly('local_games');
}

/** Opens a game or a browser check in an installed browser, or in the default one. */
export function localOpenGame(url: string, browser?: string): Promise<void> {
  return desktopOnly('local_open_game', { url, browser: browser ?? null });
}

/** Downloads the vendor tools of a sign-in provider (`antigravity`, `claude` or `github_copilot`). */
export function localDownloadTools(kind: 'antigravity' | 'claude' | 'github_copilot'): Promise<LocalToolsRun> {
  return desktopOnly('local_download_tools', { kind });
}

export function localGetNetworkConfig(): Promise<LocalNetworkConfigView> {
  return desktopOnly('local_get_network_config');
}

/**
 * Saves the proxy settings and pushes them to Flow and Combine. With
 * `keepCredentials`, a stored user name and password stay when the config has
 * none: the page never holds a saved password.
 */
export function localApplyNetworkConfig(
  config: LocalNetworkConfig,
  keepCredentials = false,
): Promise<LocalApplyNetworkResult> {
  return desktopOnly('local_apply_network_config', { config, fort: null, keepCredentials });
}

/** Looks for Ollama, llama.cpp and vLLM on this computer. Only call it on a click. */
export function localScanLlmServers(): Promise<LocalLlmServer[]> {
  return desktopOnly('local_scan_llm_servers', { hostAlias: null });
}

export function localWizardStateGet(): Promise<unknown | null> {
  return desktopOnly('local_wizard_state_get');
}

export function localWizardStateSet(state: unknown): Promise<void> {
  return desktopOnly('local_wizard_state_set', { state });
}

/** Opens an http(s) URL in the system browser (from an app), else in a new tab. */
export function openExternalUrl(url: string): void {
  if (isNativeApp()) {
    void invokeHost<void>('open_external_url', { url }).catch(() => {
      window.open(url, '_blank', 'noopener,noreferrer');
    });
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

/**
 * Opens an http(s) URL in the system browser from any app.
 * Rejects when that fails; unlike {@link openExternalUrl}, never tries twice.
 */
export function openInSystemBrowser(url: string): Promise<void> {
  return invokeHost<void>('open_external_url', { url });
}

export async function getOidcSession(fort: string): Promise<OidcSessionView | null> {
  if (!isNativeApp()) return null;
  return invokeHost<OidcSessionView | null>('get_oidc_session', { fort });
}

export async function getMobileServiceCredentials(
  fort: string,
  forceRefresh = false,
): Promise<MobileServiceCredentials | null> {
  if (!hostHas('get_mobile_service_credentials')) return null;
  return invokeHost<MobileServiceCredentials | null>('get_mobile_service_credentials', { fort, forceRefresh });
}

export async function discoverFort(fortUrl: string): Promise<FortDiscovery> {
  return invokeHost('discover_fort', { fortUrl });
}

export type StartFortLoginResponse =
  | { status: 'ready'; auth_url: string; state: string }
  | { status: 'http_fallback_required'; http_url: string; https_url: string; reason: string };

export async function startFortLogin(params: {
  fort: string;
  fortUrl: string;
  redirectUri: string;
  allowInsecureHttp?: boolean;
}): Promise<StartFortLoginResponse> {
  await oidcCancel;
  return invokeHost('start_fort_login', {
    fort: params.fort,
    fortUrl: params.fortUrl,
    redirectUri: params.redirectUri,
    allowInsecureHttp: params.allowInsecureHttp ?? false,
  });
}

export async function startOidcLogin(params: {
  fort: string;
  server_url: string;
  issuer_url: string;
  client_id: string;
  redirect_uri: string;
}): Promise<{ auth_url: string; state: string }> {
  await oidcCancel;
  return invokeHost('start_oidc_login', {
    fort: params.fort,
    serverUrl: params.server_url,
    issuerUrl: params.issuer_url,
    clientId: params.client_id,
    redirectUri: params.redirect_uri,
  });
}

export async function completeOidcCallback(
  fort: string,
  callbackUrl: string,
): Promise<CompleteOidcResponse | null> {
  return settleSignIn(fort, await invokeHost<SignInAnswer>('complete_oidc_callback', { fort, callbackUrl }));
}

/** The app holds a sign-in up while messages of another account wait on the same fort. */
type SignInAnswer = CompleteOidcResponse | { status: 'other_account'; waiting: number };

/** Asks the user about the other account's messages. Null when they kept them, and with them the earlier sign-in. */
async function settleSignIn(fort: string, answer: SignInAnswer): Promise<CompleteOidcResponse | null> {
  while (answer && 'status' in answer && answer.status === 'other_account') {
    const discard = answer.waiting;
    if (!(await confirmUnsent('switch', discard))) {
      await invokeHost('cancel_sign_in', { fort });
      return null;
    }
    answer = await invokeHost<SignInAnswer>('finish_sign_in', { fort, discard });
    endOutboxes(fort);
  }
  return answer as CompleteOidcResponse;
}

/**
 * Asks about a sign-in that the app completed by itself and holds up, whatever the page
 * shows by then. {@link NATIVE_SIGN_IN_EVENT} then says how it ended.
 */
export function installHeldSignIn(): void {
  if (!hostHas('finish_sign_in')) return;
  window.addEventListener(NATIVE_SIGN_IN_EVENT, (e) => {
    const held = (e as CustomEvent<NativeSignIn | undefined>).detail;
    if (!held?.waiting) return;
    const { fort, waiting } = held;
    const ended = (detail: NativeSignIn) => window.dispatchEvent(new CustomEvent(NATIVE_SIGN_IN_EVENT, { detail }));
    void settleSignIn(fort, { status: 'other_account', waiting }).then(
      (session) => ended(session ? { fort } : { fort, cancelled: true }),
      (err: unknown) => ended({ fort, error: err instanceof Error ? err.message : String(err) }),
    );
  });
}

export async function checkOidcSession(
  fort: string,
): Promise<{ authenticated: boolean; expires_at?: string | null; identity?: OidcSessionView['identity'] }> {
  if (!isNativeApp()) return { authenticated: false };
  return invokeHost('check_oidc_session', { fort });
}

/** Signs out. False when messages wait to be sent and the user kept them: then nothing changed. */
export async function oidcLogout(fort: string): Promise<boolean> {
  let waiting = 0;
  while (isNativeApp()) {
    // The app refuses to delete more than the user was told of.
    const answer = await invokeHost<{ waiting?: number } | null>('oidc_logout', waiting ? { fort, discard: waiting } : { fort });
    if (!answer?.waiting) {
      endOutboxes(fort);
      break;
    }
    waiting = answer.waiting;
    if (!(await confirmUnsent('sign-out', waiting))) return false;
  }
  // A signed-out fort opens at its first service next time.
  clearFortLocation(fort);
  forgetFortIcon(fort);
  return true;
}

/**
 * Opens the sign-in page. Rejects when the desktop app can't start the system
 * browser: `window.open` is no way out there, since it goes through the same
 * launcher and WebKitGTK drops it without a click.
 */
export async function openOidcUrl(url: string): Promise<void> {
  if (window.WorkFortAndroid) {
    window.WorkFortAndroid.openCustomTab(url);
  } else if (isNativeApp()) {
    // Hand off to the system browser; the loopback listener or the app's
    // own link brings the callback back.
    await openInSystemBrowser(url);
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

/** The last cancel. A new sign-in waits for it, or it could be the one cancelled. */
let oidcCancel: Promise<void> = Promise.resolve();

/** Ends the pending desktop sign-in: its loopback listener, or its fort lookup. */
export async function cancelOidcLoopback(): Promise<void> {
  if (!isNativeApp() || isAndroid()) return;
  oidcCancel = invokeHost<void>('cancel_oidc_loopback').catch(() => {});
  await oidcCancel;
}

/** Window event of a loopback host: a sign-in that it completed by itself has ended. */
export const NATIVE_SIGN_IN_EVENT = 'workfort:signed-in';
export interface NativeSignIn {
  fort: string;
  /** Why it failed, as a sentence. */
  error?: string;
  /** It isn't done: this many messages of another account wait. See {@link installHeldSignIn}. */
  waiting?: number;
  /** The user kept those messages. */
  cancelled?: boolean;
}

/** Events of the desktop app. */
export const OIDC_CALLBACK_EVENT = 'workfort://oidc-callback';
/** Emitted with a route when the user clicks a desktop toast. */
export const DESKTOP_OPEN_ROUTE_EVENT = 'workfort://open-route';

/**
 * Asks the app to raise a native toast; clicking it focuses the window and emits
 * {@link DESKTOP_OPEN_ROUTE_EVENT} with `route`.
 */
export async function showDesktopNotification(params: {
  title: string;
  body?: string | null;
  route?: string | null;
  /** Keep the notification server quiet: Scope already played (or muted) the app's sound. */
  silent?: boolean;
  /** Bell id of a critical notification: its toast stays until clicked or closed. */
  criticalId?: number;
}): Promise<void> {
  if (!isDesktopApp()) return;
  await invokeHost<void>('show_desktop_notification', {
    title: params.title,
    body: params.body ?? null,
    route: params.route ?? null,
    silent: params.silent ?? false,
    criticalId: params.criticalId ?? null,
  });
}

/** Emitted with the bell id when the user clicks or closes a critical desktop toast. */
export const DESKTOP_CRITICAL_HANDLED_EVENT = 'workfort://critical-handled';

/** Takes down the toasts of critical notifications that are no longer unread. */
export async function closeCriticalNotifications(ids: number[], noneLeft: boolean): Promise<void> {
  if (!isDesktopApp()) return;
  await invokeHost<void>('close_critical_notifications', { ids, noneLeft });
}

/** Tells Android's notification service that a critical notification was read in the shell. */
export function dismissAndroidCritical(service: string, sourceId: number): void {
  window.WorkFortAndroid?.dismissCriticalNotification?.(service, String(sourceId));
}

/**
 * Subscribes to an event of the desktop app, which sends it as an event of the
 * window; returns an unlisten function (no-op elsewhere).
 */
export async function listenHost<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
  if (!isDesktopApp()) return () => {};
  const on = (e: Event) => handler((e as CustomEvent<T>).detail);
  window.addEventListener(event, on);
  return () => window.removeEventListener(event, on);
}

export function startAndroidNotifications(serverUrl: string, sessionToken: string, fortName: string): void {
  window.WorkFortAndroid?.startNotificationService(serverUrl, sessionToken, fortName);
}

/**
 * Hands the OIDC access token and the services advertising a `notification_path`
 * to Android's notification service (one stream per service besides Sharkfin's).
 */
export function setAndroidNotificationAuth(creds: MobileServiceCredentials): void {
  window.WorkFortAndroid?.setNotificationAuth?.(
    creds.oidc_token ?? '',
    JSON.stringify(creds.notification_services ?? []),
  );
}

/** Window event Android dispatches when a notification stream's OIDC token was rejected. */
export const ANDROID_NOTIFICATION_AUTH_EVENT = 'workfort:android-notification-auth';

let notificationAuthFort: string | null = null;
let notificationAuthInstalled = false;

/**
 * Answers Android's {@link ANDROID_NOTIFICATION_AUTH_EVENT} for `fort` with
 * freshly refreshed credentials. Installs one listener; later calls switch the fort.
 */
export function installAndroidNotificationAuthRefresh(
  fort: string,
  fetchCreds: (fort: string, forceRefresh: boolean) => Promise<MobileServiceCredentials | null> = getMobileServiceCredentials,
): void {
  notificationAuthFort = fort;
  if (notificationAuthInstalled || typeof window === 'undefined') return;
  notificationAuthInstalled = true;
  window.addEventListener(ANDROID_NOTIFICATION_AUTH_EVENT, () => {
    const current = notificationAuthFort;
    if (!current) return;
    fetchCreds(current, true)
      .then((creds) => {
        if (creds) setAndroidNotificationAuth(creds);
      })
      .catch(() => {});
  });
}

export function stopAndroidNotifications(): void {
  window.WorkFortAndroid?.stopNotificationService();
}

export function getMobileServiceStatus(): MobileServiceStatus | null {
  if (!window.WorkFortAndroid) return null;
  try {
    return JSON.parse(window.WorkFortAndroid.getServiceStatus()) as MobileServiceStatus;
  } catch {
    return null;
  }
}

export function getAndroidNotificationPreferences(): NotificationPreferences | null {
  const raw = window.WorkFortAndroid?.getNotificationPreferences?.();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as NotificationPreferences;
  } catch {
    return null;
  }
}

export function setAndroidNotificationPreferences(
  prefs: NotificationPreferences,
): NotificationPreferences | null {
  const raw = window.WorkFortAndroid?.setNotificationPreferences?.(JSON.stringify(prefs));
  if (!raw) return null;
  try {
    return JSON.parse(raw) as NotificationPreferences;
  } catch {
    return null;
  }
}

export function requestBatteryExemption(): void {
  window.WorkFortAndroid?.requestBatteryOptimizationExemption();
}

export function requestNotificationPermission(): void {
  window.WorkFortAndroid?.requestNotificationPermission();
}

export function retryPushDisconnect(): void {
  window.WorkFortAndroid?.retryPushDisconnect?.();
}

export function setAndroidSystemBarTheme(isDark: boolean): void {
  window.WorkFortAndroid?.setSystemBarTheme(isDark);
}

export function syncAndroidHourCycle(): 'h23' | 'h12' | undefined {
  if (typeof window === 'undefined' || !window.WorkFortAndroid?.is24HourFormat) {
    return undefined;
  }
  const cycle: 'h23' | 'h12' = window.WorkFortAndroid.is24HourFormat() ? 'h23' : 'h12';
  window.__WORKFORT_HOUR_CYCLE__ = cycle;
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.dataset.hourCycle = cycle;
  }
  return cycle;
}

export function consumePendingCallbackUrl(): string {
  return window.WorkFortAndroid?.consumePendingCallbackUrl() || takePendingCallbackUrl();
}

/** A route taken from the Android bridge by {@link peekPendingRoute}, not yet consumed. */
let peekedRoute = '';

function takeNativePendingRoute(): string {
  try {
    return window.WorkFortAndroid?.consumePendingRoute() || takePendingRoute() || takeCarriedRoute();
  } catch {
    return '';
  }
}

/**
 * Returns the notification route Android launched the app with, without
 * consuming it (startup restore uses it to skip the saved location). Only
 * routes starting with `/` count.
 */
export function peekPendingRoute(): string {
  if (!peekedRoute) peekedRoute = takeNativePendingRoute();
  return peekedRoute.startsWith('/') ? peekedRoute : '';
}

/**
 * Takes the notification route Android launched the app with, once: a later
 * call (a shell reload, Force Refresh) gets an empty string.
 */
export function consumePendingRoute(): string {
  const peeked = peekedRoute;
  peekedRoute = '';
  const native = takeNativePendingRoute();
  return native || peeked;
}

let installed = false;

/** True when `url` points at the same app origin as `location` (scheme + host). */
export function isSameAppOrigin(url: URL, location: { protocol: string; host: string }): boolean {
  return url.protocol === location.protocol && url.host === location.host;
}

/**
 * Native code does all the work (`go/scope/internal/providersignin`): the page passes the account
 * name and gets a status back, never a token.
 */
export function createWorkFortProviderSignIn(
  location: { pathname: string } = window.location,
): WorkFortProviderSignIn {
  return Object.freeze({
    providers: Object.freeze(['openai-chatgpt']),
    async start({ provider, account }: { provider: string; account: string }) {
      // Still URL-encoded, as in the page's own API calls.
      const fort = /^\/forts\/([^/]+)/.exec(location.pathname)?.[1] ?? '';
      try {
        return await invokeHost<ProviderSignInResult>('start_provider_sign_in', {
          fort,
          provider,
          account,
        });
      } catch (e) {
        console.error('Provider sign-in could not start:', e);
        return { status: 'failed' as const, reason: "The app couldn't start the sign-in." };
      }
    },
    cancel: () => invokeHost<void>('cancel_provider_sign_in').catch(() => {}),
  });
}

/**
 * The address a link would leave the app for, or `null` when the page may
 * follow it itself: the app's own origin, empty frames, the app's own blobs,
 * and `javascript:` links (they run in the page and never navigate). The
 * app decides what happens to the rest.
 */
export function linkLeavingApp(
  href: string,
  location: { href: string; protocol: string; host: string },
): URL | null {
  let url: URL;
  try {
    url = new URL(href, location.href);
  } catch {
    return null;
  }
  switch (url.protocol) {
    case 'javascript:':
    case 'about:':
      return null;
    case 'blob:':
      try {
        return isSameAppOrigin(new URL(url.pathname), location) ? null : url;
      } catch {
        return url;
      }
    default:
      return isSameAppOrigin(url, location) ? null : url;
  }
}

/**
 * Hands every link that leaves the app to `open`, whether it is
 * clicked (with or without `target="_blank"`, also inside shadow roots and
 * service UIs) or opened with `window.open`. The Android WebView reports no new
 * windows, and would otherwise load the address in the app's only window.
 * Links that a service UI handles itself (`preventDefault`) are left alone.
 */
export function installExternalLinkHandler(
  open: (url: string) => void,
  win: Window = window,
): void {
  win.document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    const link = event
      .composedPath()
      .find(
        (el): el is HTMLAnchorElement | HTMLAreaElement =>
          el instanceof HTMLAnchorElement || el instanceof HTMLAreaElement,
      );
    if (!link || !link.hasAttribute('href')) return;
    const leaving = linkLeavingApp(link.href, win.location);
    if (!leaving) return;
    event.preventDefault();
    open(leaving.href);
  });

  const nativeOpen = win.open.bind(win);
  win.open = (url?: string | URL, target?: string, features?: string) => {
    const leaving =
      url === undefined || url === '' ? null : linkLeavingApp(String(url), win.location);
    if (!leaving) return nativeOpen(url, target, features);
    open(leaving.href);
    return null;
  };
}

/**
 * A click on a service's file with the `download` attribute
 * becomes a plain navigation, which `MainActivity` gives to the system's downloads. The
 * WebView would fetch such a file by itself, without the page's token, and be refused.
 */
export function installFileLinkHandler(
  navigate: (url: string) => void = (url) => window.location.assign(url),
  win: Window = window,
): void {
  win.document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    const link = event.composedPath().find((el): el is HTMLAnchorElement => el instanceof HTMLAnchorElement);
    if (!link?.hasAttribute('download') || !link.hasAttribute('href')) return;
    const url = new URL(link.href, win.location.href);
    if (url.origin !== win.location.origin || !/^\/forts\/[^/]+\/api\/./.test(url.pathname)) return;
    event.preventDefault();
    navigate(url.href);
  });
}

/**
 * In an app: sends links that leave it to the system browser, saves services'
 * files, and publishes `window.__WORKFORT_PROVIDER_SIGNIN__`. The host lets the
 * page navigate nowhere else. Does nothing in a browser.
 */
export function installHostPage(): void {
  if (installed || !loopbackHost()) return;
  installed = true;
  if (hostHas('start_provider_sign_in')) window.__WORKFORT_PROVIDER_SIGNIN__ = createWorkFortProviderSignIn();
  installExternalLinkHandler((url) => {
    void openInSystemBrowser(url).catch(() => console.warn('Could not open a link'));
  });
  if (isAndroid()) installFileLinkHandler();
  else if (hostHas('start_media_download')) installFileLinkHandler(startMediaDownload);
}

/** How a 3D printer's connection is (`go/scope/internal/printerbridge`). */
export type PrinterState =
  | 'off' | 'connecting' | 'connected'
  | 'printer_offline' | 'printer_access_code' | 'printer_busy' | 'printer_changed'
  // For a maker whose printers only take commands in that mode. Only with `allow_control`. The Centauri Carbon 2 has none.
  | 'developer_mode_off'
  | 'fort_offline' | 'signed_out' | 'no_service' | 'not_allowed' | 'replaced';

/** A 3D printer on the user's network. The app keeps its address and access code to itself. */
export interface Printer {
  id: string;
  name: string;
  /** The maker and the model. */
  model: string;
  shared: boolean;
  allow_control: boolean;
  state: PrinterState;
  /** The fort it is shared with. */
  fort?: string;
  fort_name?: string;
  /** The fort has it from this computer, as far as the app knows: not from another one, and it didn't refuse it. */
  bridged?: boolean;
  /** The last file was on the user's own network, at an address they have not trusted. */
  untrusted_storage?: boolean;
}
export interface PrintersStatus { printers: Printer[] }

export const PRINTERS_STATUS = 'printers_status';
export const PRINTERS_STATUS_EVENT = 'workfort://printers-status';

export const getPrinters = (): Promise<PrintersStatus> => invokeHost(PRINTERS_STATUS);
/** Opens the app's window to add one (`src/printer`). */
export const openAddPrinter = (): Promise<PrintersStatus> => invokeHost('printers_add');
/** On shares it with the fort that is open, read-only. Off closes its connections at once. */
export const sharePrinter = (id: string, enabled: boolean): Promise<PrintersStatus> => invokeHost('printers_share', { id, enabled });
/** These only open the app's window, where the user decides: what the fort can do, a new access code, or to trust another printer. */
export const openEditPrinter = (id: string): Promise<PrintersStatus> => invokeHost('printers_edit', { id });
export const openPrinterCode = (id: string): Promise<PrintersStatus> => invokeHost('printers_code', { id });
/** As `openPrinterCode`, for a request of the fort's own interface (`printer-credentials.ts`): the app checks that the printer is that fort's. */
export const PRINTERS_CREDENTIALS = 'printers_credentials';
export const openPrinterCredentials = (id: string): Promise<PrintersStatus> => invokeHost(PRINTERS_CREDENTIALS, { id });
export const openReconnectPrinter = (id: string): Promise<PrintersStatus> => invokeHost('printers_reconnect', { id });
export const removePrinter = (id: string): Promise<PrintersStatus> => invokeHost('printers_remove', { id });

/** Whether a Fort manages this computer (`go/scope/internal/thiscomputer`). `checking`: the service is finding out. */
export interface ThisComputer {
  state: 'unsupported' | 'not_managed' | 'managed' | 'checking';
  fort_name?: string;
  /** One of the user's Forts has Devices. */
  can_enroll: boolean;
}
/** What the Fort knows about it. Empty: unknown. */
export interface ThisComputerDetails {
  fort_name: string;
  name: string;
  type: string;
  no_type: boolean;
  enrolled_at: string;
  last_contact_at: string;
}

export const THIS_COMPUTER_STATUS = 'this_computer_status';
export const THIS_COMPUTER_EVENT = 'workfort://this-computer';

export const getThisComputer = (): Promise<ThisComputer> => invokeHost(THIS_COMPUTER_STATUS);
export const getThisComputerDetails = (): Promise<ThisComputerDetails> => invokeHost('this_computer_details');
/** Only opens the app's window (`src/enroll`), where the user decides. */
export const openEnrollThisComputer = (): Promise<void> => invokeHost('this_computer_enroll_open');
