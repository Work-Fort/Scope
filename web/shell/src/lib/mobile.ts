import { markSignedOut } from './app-variant';
import {
  hostHas,
  invokeHost,
  isNativeApp,
  isTauri,
  loopbackHost,
  takePendingCallbackUrl,
  takePendingRoute,
} from './host';
import { clearFortLocation } from './last-location';

export { hostHas, isNativeApp, isTauri };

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

export interface WorkFortMedia {
  /** Replaces `/forts/{fort}/api/{service}` in attachment and media URLs. */
  baseUrl(fort: string, service: string): string;
  /** Required on uploads (POST, PUT, PATCH) and DELETE; signed media URLs need no header. */
  readonly uploadHeaders: Readonly<Record<string, string>>;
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
    __TAURI_INTERNALS__?: unknown;
    WorkFortAndroid?: WorkFortAndroidBridge;
    __WORKFORT_HOUR_CYCLE__?: 'h23' | 'h12';
    __WORKFORT_TIME_ZONE__?: string;
    /**
     * The system's UTC offsets over time, oldest first. Set and cleared together
     * with `__WORKFORT_TIME_ZONE__`; see `time-zone.ts`.
     */
    __WORKFORT_TIME_ZONE_OFFSETS__?: TimeZoneOffset[];
    /**
     * Loopback address for Sharkfin attachments and media in the Tauri app,
     * set before any service UI loads. Undefined on the web and when the
     * loopback proxy is not running.
     */
    __WORKFORT_MEDIA__?: WorkFortMedia;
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

/** Any Android app, also one whose host has no `WorkFortAndroid`. */
export function isAndroidApp(): boolean {
  return isAndroid() || loopbackHost()?.info.platform === 'android';
}

/** The iOS app. An iPad may call itself a Mac, but Macs have no touch screen. */
export function isTauriIos(): boolean {
  if (!isTauri() || isAndroid()) return false;
  const { userAgent, maxTouchPoints } = navigator;
  return /iPhone|iPad|iPod/.test(userAgent) || (/Macintosh/.test(userAgent) && maxTouchPoints > 1);
}

/** Tauri on a desktop OS (Linux/macOS/Windows), not a phone or tablet app. */
export function isTauriDesktop(): boolean {
  return isTauri() && !isAndroid() && !isTauriIos();
}

/** The desktop app, whatever hosts it: Tauri, or the Go core with its loopback server. */
export function isDesktopApp(): boolean {
  return isTauriDesktop() || loopbackHost()?.info.platform === 'desktop';
}

const invokeTauri = invokeHost;

/** Desktop: the current per-service app badge counts kept by Rust. */
export async function getServiceBadges(): Promise<Record<string, number> | null> {
  if (!isTauri()) return null;
  return invokeTauri<Record<string, number>>('get_service_badges');
}

/** Desktop tray preferences (`tray.rs`). */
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
  return invokeTauri<DesktopPrefs>('desktop_prefs_get');
}

export async function setCloseToTray(closeToTray: boolean): Promise<void> {
  if (!isDesktopApp()) return;
  await invokeTauri<void>('desktop_prefs_set', { closeToTray });
}

/** Tells the tray menu what its quick extend adds to a phone's loan. */
export async function setTrayLoanMinutes(minutes: number): Promise<void> {
  if (!isDesktopApp()) return;
  await invokeTauri<void>('set_default_loan_minutes', { minutes });
}

/** Path of the desktop app's log file; null elsewhere or when there is none. */
export async function getLogFile(): Promise<string | null> {
  if (!isDesktopApp()) return null;
  return invokeTauri<string | null>('get_log_file');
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
  /** The phone's owner, when they lent it. */
  lent_by?: string;
}

/** One USB device the desktop device bridge sees. */
export interface DeviceBridgeDevice {
  local_id: string;
  kind: string;
  serial: string;
  label: string;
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

/** Desktop device bridge status (`get_device_bridge_status`). */
export interface DeviceBridgeStatus {
  enabled: boolean;
  connection: DeviceBridgeConnection;
  error: string | null;
  devices: DeviceBridgeDevice[];
  /** Address of the single-host TCP bridge, when it listens. */
  local_listen: string | null;
}

/** Emitted whenever the device bridge status changes. */
export const DEVICE_BRIDGE_STATUS_EVENT = 'workfort://device-bridge-status';

export async function getDeviceBridgeStatus(): Promise<DeviceBridgeStatus | null> {
  if (!isDesktopApp()) return null;
  return invokeTauri<DeviceBridgeStatus>('get_device_bridge_status');
}

/** The device bridge kill-switch; resolves to the new status. */
export async function setDeviceBridgeEnabled(enabled: boolean): Promise<DeviceBridgeStatus | null> {
  if (!isDesktopApp()) return null;
  return invokeTauri<DeviceBridgeStatus>('set_device_bridge_enabled', { enabled });
}

/** What the tray menu asks of the window for a phone (`tray.rs`, `PhoneRequest`). */
export type DeviceBridgeRequest =
  | { action: 'lend' | 'extend'; local_id: string }
  | { action: 'failed'; message: string };

export const DEVICE_BRIDGE_REQUEST_EVENT = 'workfort://device-bridge-request';

/** Lends a shared phone to an agent's VM or a job. Rejects with a sentence for the user. */
export const lendDevice = (deviceId: string, to: { vmId?: string; jobId?: string }, seconds: number): Promise<void> =>
  invokeTauri('lend_device', { deviceId, vmId: to.vmId ?? null, jobId: to.jobId ?? null, seconds });

/** Adds `seconds` to a phone's loan, up to 7 days from now. */
export const extendDeviceLoan = (deviceId: string, leaseId: string, seconds: number): Promise<void> =>
  invokeTauri('extend_device_loan', { deviceId, leaseId, seconds });

/** Ends a phone's loan at once. */
export const takeBackDevice = (deviceId: string): Promise<void> => invokeTauri('take_back_device', { deviceId });

/** Newest stable Scope release (`app_update.rs`). */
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

/** The desktop update checker's state (`app_update.rs`). */
export interface AppUpdateState {
  current_version: string;
  platform: AppUpdatePlatform;
  latest: AppUpdateRelease | null;
  /** `latest` is newer than this build. */
  update_available: boolean;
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
  return invokeTauri<AppUpdateState>('get_app_update_state');
}

export async function checkForAppUpdate(): Promise<AppUpdateState | null> {
  if (!isDesktopApp()) return null;
  return invokeTauri<AppUpdateState>('check_for_app_update');
}

export async function dismissAppUpdate(version?: string): Promise<AppUpdateState | null> {
  if (!isDesktopApp()) return null;
  return invokeTauri<AppUpdateState>('dismiss_app_update', { version: version ?? null });
}

// ── Updated on disk: desktop (`binary_update.rs`) ───────────────────────────

/** Emitted with whether an updated WorkFort binary waits on disk. */
export const BINARY_UPDATED_EVENT = 'workfort://binary-updated';

export async function getBinaryUpdated(): Promise<boolean> {
  if (!isDesktopApp()) return false;
  return invokeTauri<boolean>('get_binary_updated');
}

/** Exits and starts the updated binary; rejects when there is none. */
export async function restartWorkfort(): Promise<void> {
  if (!isDesktopApp()) return;
  await invokeTauri<void>('restart_workfort');
}

// ── Downloads: desktop and iOS (`media_download/in_app.rs`) ─────────────────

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
export const showsMediaDownloads = (): boolean => (isTauri() && !isAndroid()) || isDesktopApp();

export async function listMediaDownloads(): Promise<MediaDownloads | null> {
  if (!showsMediaDownloads()) return null;
  return invokeTauri<MediaDownloads | null>('list_media_downloads');
}

/** Each resolves to false when the download is no longer in a state for it. */
/** Go desktop host: saves a service's file to Downloads, straight from the storage. */
export function startMediaDownload(url: string): void {
  const { pathname, search } = new URL(url);
  void invokeTauri('start_media_download', { url: pathname + search }).catch(() => console.warn('Could not save a file'));
}

export const cancelMediaDownload = (id: number): Promise<boolean> => invokeTauri('cancel_media_download', { id });
export const retryMediaDownload = (id: number): Promise<boolean> => invokeTauri('retry_media_download', { id });
export const dismissMediaDownload = (id: number): Promise<boolean> => invokeTauri('dismiss_media_download', { id });

/** Desktop only: shows a finished download in the file manager. Rejects with a text for the user. */
export const revealMediaDownload = (id: number): Promise<void> => invokeTauri('reveal_media_download', { id });

// ── Local WorkFort stack & runtime updates (`local/updates.rs`) ──────────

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
  return invokeTauri<LocalStackUpdates>('get_local_stack_updates');
}

export async function applyLocalStackUpdates(allowActiveWorkers = false): Promise<LocalStackApplyOutcome | null> {
  if (!isDesktopApp()) return null;
  return invokeTauri<LocalStackApplyOutcome>('apply_local_stack_updates', { allowActiveWorkers });
}

// ── Local WorkFort onboarding agent (`local/onboarding.rs`) ──────────────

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
  return invokeTauri<LocalOnboardingAgent>('local_bootstrap_onboarding_agent', { profile: profile ?? null });
}

// ── Local WorkFort setup (`local/commands.rs`) ──────────────────────────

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
  return invokeTauri<T>(cmd, args);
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

/** Whether Local WorkFort can open games, and where (`local/games.rs`). */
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

/** Opens an http(s) URL in the system browser (desktop, loopback host), else a new tab. */
export function openExternalUrl(url: string): void {
  if (isTauriDesktop() || loopbackHost()) {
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
): Promise<CompleteOidcResponse> {
  return invokeHost('complete_oidc_callback', { fort, callbackUrl });
}

export async function checkOidcSession(
  fort: string,
): Promise<{ authenticated: boolean; expires_at?: string | null; identity?: OidcSessionView['identity'] }> {
  if (!isNativeApp()) return { authenticated: false };
  return invokeHost('check_oidc_session', { fort });
}

export async function oidcLogout(fort: string): Promise<void> {
  // A signed-out fort opens at its first service next time.
  clearFortLocation(fort);
  if (!isNativeApp()) return;
  markSignedOut();
  await invokeHost('oidc_logout', { fort });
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
}

/** Tauri event names emitted by the desktop Rust side. */
export const OIDC_CALLBACK_EVENT = 'workfort://oidc-callback';
export const DESKTOP_NOTIFICATION_EVENT = 'workfort://notification';
/** Emitted with the ids of notifications whose messages were read in Sharkfin. */
export const DESKTOP_NOTIFICATIONS_READ_EVENT = 'workfort://notifications-read';
/** Emitted with `{ service, count }` when a service's app badge count changes. */
export const DESKTOP_SERVICE_BADGE_EVENT = 'workfort://service-badge';
/** Emitted with a route when the user clicks a desktop toast. */
export const DESKTOP_OPEN_ROUTE_EVENT = 'workfort://open-route';

/**
 * Asks Rust to raise a native toast; clicking it focuses the window and emits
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
  await invokeTauri<void>('show_desktop_notification', {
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
  await invokeTauri<void>('close_critical_notifications', { ids, noneLeft });
}

/** Tells Android's notification service that a critical notification was read in the shell. */
export function dismissAndroidCritical(service: string, sourceId: number): void {
  window.WorkFortAndroid?.dismissCriticalNotification?.(service, String(sourceId));
}

export interface DesktopNotificationPayload {
  /** Local store row id, as in `/api/notifications`; null if storing it failed. */
  id?: number | null;
  service: string;
  title: string;
  body?: string | null;
  urgency: string;
  route?: string | null;
  /** Upstream message id. */
  source_id?: number | null;
  channel?: string | null;
  from?: string | null;
  created_at: string;
  /** For the bell only: another popup already tells the user (a `sudo` request). */
  quiet?: boolean;
  /** Sound key the sender asked for (`workfort.common.v1.Notification.sound`). */
  sound?: string | null;
}

/**
 * Subscribes to an event of the app; returns an unlisten function (no-op in a
 * browser). The Go desktop host sends the same events by the same names, as
 * events of the window.
 */
export async function listenTauri<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
  if (loopbackHost()?.info.platform === 'desktop') {
    const on = (e: Event) => handler((e as CustomEvent<T>).detail);
    window.addEventListener(event, on);
    return () => window.removeEventListener(event, on);
  }
  if (!isTauri()) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  return listen<T>(event, (e) => handler(e.payload));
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
    return window.WorkFortAndroid?.consumePendingRoute() || takePendingRoute();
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

export interface ProxyHttpResponse {
  status: number;
  content_type: string;
  body: string;
  /** End-to-end response headers (`ETag`, ...); absent from older builds. */
  headers?: [string, string][];
}

/** Builds the fetch `Response` for a `proxy_http` answer. */
export function proxyResponse(res: ProxyHttpResponse): Response {
  // Fetch rejects a body, even "", on the null-body statuses.
  const nullBody = res.status === 204 || res.status === 205 || res.status === 304;
  const headers = new Headers();
  for (const entry of Array.isArray(res.headers) ? res.headers : []) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') {
      continue;
    }
    try {
      headers.append(entry[0], entry[1]);
    } catch {
      // Skip a header name or value fetch refuses.
    }
  }
  headers.set('Content-Type', res.content_type || 'application/octet-stream');
  return new Response(nullBody ? null : res.body, { status: res.status, headers });
}

/**
 * Request headers for `proxy_http`, as `[name, value]` pairs. Rust drops
 * credentials and framing headers (`forwardable_request_headers`); the body's
 * content type travels separately.
 */
export function proxyRequestHeaders(headers: Headers): [string, string][] {
  const out: [string, string][] = [];
  headers.forEach((value, name) => {
    if (name.toLowerCase() !== 'content-type') out.push([name, value]);
  });
  return out;
}

let shimsInstalled = false;
let wsProxyPort = 0;
let shimsReady: Promise<void> = Promise.resolve();

function shouldProxyPath(pathname: string): boolean {
  return pathname.startsWith('/api/') || /^\/forts\/[^/]+\/api\//.test(pathname);
}

/**
 * True when the fetch shim sends a request through Rust's `proxy_http`: a
 * non-GET/HEAD call to a fort API path on the app origin (`tauri://localhost`
 * on Linux/macOS, `http(s)://tauri.localhost` on Windows/Android).
 */
export function shouldProxyFetch(
  url: URL,
  method: string,
  location: { protocol: string; host: string },
): boolean {
  const upper = method.toUpperCase();
  return (
    isSameAppOrigin(url, location) &&
    shouldProxyPath(url.pathname) &&
    upper !== 'GET' &&
    upper !== 'HEAD'
  );
}

/**
 * True when `location` is a Tauri app origin: `tauri://localhost` (Linux
 * WebKitGTK, macOS WKWebView) or `http(s)://tauri.localhost` (Windows WebView2,
 * Android; `https` only with `useHttpsScheme`).
 */
export function isTauriOrigin(location: { protocol: string; hostname: string }): boolean {
  return location.protocol === 'tauri:' || location.hostname === 'tauri.localhost';
}

/** True when `url` points at the same app origin as `location` (scheme + host). */
export function isSameAppOrigin(url: URL, location: { protocol: string; host: string }): boolean {
  return url.protocol === location.protocol && url.host === location.host;
}

/**
 * Rewrites a fort-scoped WebSocket URL on a Tauri app origin to the Rust
 * loopback WebSocket proxy. Returns the input unchanged otherwise.
 *
 * Under `tauri://localhost` pages build `ws://localhost/forts/...`; under
 * `https://tauri.localhost` they build `wss://tauri.localhost/forts/...`.
 */
export function rewriteWsUrl(
  target: string,
  location: { href: string; protocol: string; hostname: string; host: string },
  port: number,
): string {
  if (port <= 0 || !isTauriOrigin(location)) return target;
  let parsed: URL;
  try {
    parsed = new URL(target, location.href);
  } catch {
    return target;
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return target;
  const sameHost =
    parsed.hostname === 'tauri.localhost' ||
    (location.protocol === 'tauri:' && parsed.host === location.host);
  if (!sameHost || !parsed.pathname.startsWith('/forts/')) return target;
  return `ws://127.0.0.1:${port}${parsed.pathname}${parsed.search}`;
}

/** Header carrying the loopback media proxy's per-launch secret. */
export const MEDIA_SECRET_HEADER = 'x-workfort-media-secret';

/** Result of the `get_media_proxy` command. */
export interface MediaProxyInfo {
  port: number;
  secret: string;
}

export function createWorkFortMedia({ port, secret }: MediaProxyInfo): WorkFortMedia {
  return Object.freeze({
    baseUrl: (fort: string, service: string) =>
      `http://127.0.0.1:${port}/forts/${encodeURIComponent(fort)}/api/${encodeURIComponent(service)}`,
    uploadHeaders: Object.freeze({ [MEDIA_SECRET_HEADER]: secret }),
  });
}

/**
 * Rust does all the work (`provider_signin.rs`): the page passes the account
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
        return await invokeTauri<ProviderSignInResult>('start_provider_sign_in', {
          fort,
          provider,
          account,
        });
      } catch (e) {
        console.error('Provider sign-in could not start:', e);
        return { status: 'failed' as const, reason: "The app couldn't start the sign-in." };
      }
    },
    cancel: () => invokeTauri<void>('cancel_provider_sign_in').catch(() => {}),
  });
}

/**
 * Turns clicks on `target="_blank"` media links into plain navigations, so that
 * saving a file doesn't depend on how the webview treats new windows. Rust saves
 * the file behind the loopback address instead of following it, and never opens
 * that address in the browser (`external_links.rs`, `media_download.rs`). On
 * Android and iOS `navigate` hands the address to Rust directly ({@link openLink}).
 */
export function installMediaLinkHandler(
  media: WorkFortMedia,
  navigate: (url: string) => void = (url) => window.location.assign(url),
): void {
  const origin = new URL(media.baseUrl('', '')).origin;
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    const link = event
      .composedPath()
      .find((el): el is HTMLAnchorElement => el instanceof HTMLAnchorElement);
    if (!link || link.target !== '_blank' || !link.href.startsWith(`${origin}/`)) return;
    event.preventDefault();
    navigate(link.href);
  });
}

/**
 * The address a link would leave the app for, or `null` when the page may
 * follow it itself: the app's own origin, empty frames, the app's own blobs,
 * and `javascript:` links (they run in the page and never navigate). Rust
 * decides what happens to the rest (`external_links.rs`).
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

/** Asks Rust to follow a link that leaves the app (`external_links.rs`). */
export function openLink(url: string): void {
  void invokeTauri<string>('open_link', { url }).catch(() => {
    console.warn('Could not open a link');
  });
}

/**
 * Android and loopback hosts: hands every link that leaves the app to `open`, whether it is
 * clicked (with or without `target="_blank"`, also inside shadow roots and
 * service UIs) or opened with `window.open`. The Android WebView reports no new
 * windows, and would otherwise load the address in the app's only window.
 * Links that a service UI handles itself (`preventDefault`) are left alone.
 */
export function installExternalLinkHandler(
  open: (url: string) => void = openLink,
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
 * Android's loopback host: a click on a service's file with the `download` attribute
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
 * Serializes a fetch body for `proxy_http`, which carries text only. Returns
 * the body's implied content type. Rejects binary bodies instead of corrupting
 * them: they belong on the loopback address (`window.__WORKFORT_MEDIA__`).
 */
export async function bodyToText(
  body: BodyInit,
): Promise<{ text: string; impliedContentType: string | null }> {
  if (typeof body === 'string') return { text: body, impliedContentType: null };
  if (body instanceof URLSearchParams) {
    return {
      text: body.toString(),
      impliedContentType: 'application/x-www-form-urlencoded;charset=UTF-8',
    };
  }
  // FormData / Blob / buffers: let Response encode it and report the
  // content type (multipart boundary, blob type) it chose.
  const res = new Response(body);
  const bytes = await res.arrayBuffer();
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { text, impliedContentType: res.headers.get('Content-Type') };
  } catch {
    throw new TypeError(
      'Binary request bodies are not supported here; upload through window.__WORKFORT_MEDIA__',
    );
  }
}

/**
 * Resolves once the Tauri shims know the WebSocket proxy port (or after a
 * short timeout) and `window.__WORKFORT_MEDIA__` is settled. Await before the
 * first fort WebSocket connects and before any service UI loads.
 */
export function tauriShimsReady(): Promise<void> {
  return shimsReady;
}

/**
 * On a loopback host, only sends links that leave the app to the system browser.
 * Else installs Tauri WebView shims (Android, Linux WebKitGTK, other desktops):
 * - Routes non-GET same-origin API calls through Tauri's `proxy_http` command
 *   because Android `shouldInterceptRequest` drops request bodies and custom
 *   scheme bodies are unreliable across WebKitGTK versions.
 * - Rewrites fort WebSocket URLs on the app origin (`ws://localhost/forts/...`
 *   under `tauri://localhost`, `ws(s)://tauri.localhost/forts/...` on Android)
 *   to the Rust loopback WebSocket proxy (`ws://127.0.0.1:<port>`).
 * - Publishes the loopback media proxy as `window.__WORKFORT_MEDIA__`.
 * - Publishes `window.__WORKFORT_PROVIDER_SIGNIN__` (desktop only).
 * - Android: sends links that leave the app to the system browser and saves
 *   media files to Downloads, through Rust's link rules (`external_links.rs`).
 */
export function installTauriShims(): void {
  if (shimsInstalled) return;
  if (loopbackHost()) {
    // Requests are real there (`host.ts`); the host lets the page navigate nowhere else.
    shimsInstalled = true;
    if (hostHas('start_provider_sign_in')) window.__WORKFORT_PROVIDER_SIGNIN__ = createWorkFortProviderSignIn();
    installExternalLinkHandler((url) => {
      void openInSystemBrowser(url).catch(() => console.warn('Could not open a link'));
    });
    if (isAndroid()) installFileLinkHandler();
    else if (hostHas('start_media_download')) installFileLinkHandler(startMediaDownload);
    return;
  }
  if (!isTauri()) return;
  shimsInstalled = true;

  if (isTauriDesktop()) {
    window.__WORKFORT_PROVIDER_SIGNIN__ = createWorkFortProviderSignIn();
  }
  if (isAndroid()) installExternalLinkHandler();

  const portLookup = invokeTauri<number>('get_ws_proxy_port')
    .then((port) => {
      if (port > 0) wsProxyPort = port;
    })
    .catch(() => {});
  // No timeout: service UIs read the address once, so it must not come late.
  const mediaLookup = invokeTauri<MediaProxyInfo>('get_media_proxy')
    .then((info) => {
      const media = createWorkFortMedia(info);
      window.__WORKFORT_MEDIA__ = media;
      // Android and iOS have no Rust side that catches the navigation: hand
      // the file to Rust, which saves it (`media_download.rs`).
      installMediaLinkHandler(media, isTauriDesktop() ? undefined : openLink);
    })
    .catch((e) => console.error('Media proxy unavailable; attachments will not work:', e));
  const portOrTimeout = Promise.race([
    portLookup,
    new Promise<void>((resolve) => setTimeout(resolve, 2000)),
  ]);
  shimsReady = Promise.all([portOrTimeout, mediaLookup]).then(() => {});

  const nativeFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl, window.location.href);
    } catch {
      return nativeFetch(input, init);
    }

    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();

    if (shouldProxyFetch(parsed, method, window.location)) {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      let contentType = headers.get('Content-Type');
      let body: string | null = null;
      if (init?.body !== undefined && init.body !== null) {
        const { text, impliedContentType } = await bodyToText(init.body);
        body = text;
        contentType = contentType ?? impliedContentType;
      } else if (input instanceof Request) {
        const { text } = await bodyToText(await input.clone().blob());
        body = text.length > 0 ? text : null;
      }

      const query = parsed.search.startsWith('?') ? parsed.search.slice(1) : null;
      const res = await invokeTauri<ProxyHttpResponse>('proxy_http', {
        method,
        path: parsed.pathname,
        query: query || null,
        body,
        contentType,
        headers: proxyRequestHeaders(headers),
      });

      return proxyResponse(res);
    }

    return nativeFetch(input, init);
  };

  const NativeWebSocket = window.WebSocket;
  const WrappedWebSocket = function (
    this: WebSocket,
    url: string | URL,
    protocols?: string | string[],
  ) {
    const raw = typeof url === 'string' ? url : url.toString();
    const target = rewriteWsUrl(raw, window.location, wsProxyPort);
    return protocols !== undefined
      ? new NativeWebSocket(target, protocols)
      : new NativeWebSocket(target);
  } as unknown as typeof WebSocket;

  WrappedWebSocket.prototype = NativeWebSocket.prototype;
  Object.defineProperties(WrappedWebSocket, {
    CONNECTING: { value: NativeWebSocket.CONNECTING },
    OPEN: { value: NativeWebSocket.OPEN },
    CLOSING: { value: NativeWebSocket.CLOSING },
    CLOSED: { value: NativeWebSocket.CLOSED },
  });
  window.WebSocket = WrappedWebSocket;
}
