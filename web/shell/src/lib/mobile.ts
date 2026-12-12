import { initDictation } from './dictation';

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

export interface MobileServiceCredentials {
  fort_name: string;
  server_url: string;
  session_token: string;
  last_notification_id: number;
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
  suppressedNow?: boolean;
  suppressionReason?: 'muted' | 'quiet_hours' | null;
}

interface WorkFortAndroidBridge {
  openCustomTab(url: string): void;
  startNotificationService(serverUrl: string, sessionToken: string, fortName: string): void;
  stopNotificationService(): void;
  getServiceStatus(): string;
  getNotificationPreferences?(): string;
  setNotificationPreferences?(json: string): string;
  requestBatteryOptimizationExemption(): void;
  requestNotificationPermission(): void;
  setSystemBarTheme(isDark: boolean): void;
  is24HourFormat?(): boolean;
  consumePendingCallbackUrl(): string;
  consumePendingRoute(): string;
  startDictation?(): void;
  stopDictation?(): void;
  cancelDictation?(): void;
  getDictationStatus?(): string;
  setWhisperModel?(modelId: string): void;
  downloadWhisperModel?(modelId: string): void;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
    WorkFortAndroid?: WorkFortAndroidBridge;
    __WORKFORT_HOUR_CYCLE__?: 'h23' | 'h12';
    WorkFortVoice?: {
      available: () => boolean;
      start: (options?: {
        target?: HTMLElement | null;
        onPartial?: (text: string) => void;
        onResult?: (text: string, detail: unknown) => void;
      }) => void;
      toggle: (options?: {
        target?: HTMLElement | null;
        onPartial?: (text: string) => void;
        onResult?: (text: string, detail: unknown) => void;
      }) => void;
      stop: () => void;
      cancel: () => void;
      getStatus: () => unknown;
      subscribe: (listener: (status: unknown) => void) => () => void;
      setModel: (modelId: 'live.en' | 'tiny.en' | 'base.en' | 'small.en') => void;
      downloadModel: (modelId: 'live.en' | 'tiny.en' | 'base.en' | 'small.en') => void;
    };
  }
}

export function isTauri(): boolean {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

export function isAndroid(): boolean {
  return typeof window !== 'undefined' && Boolean(window.WorkFortAndroid);
}

export function hasNativeDictation(): boolean {
  return typeof window !== 'undefined' && Boolean(window.WorkFortAndroid?.startDictation);
}

async function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

export async function getOidcSession(fort: string): Promise<OidcSessionView | null> {
  if (!isTauri()) return null;
  return invokeTauri<OidcSessionView | null>('get_oidc_session', { fort });
}

export async function getMobileServiceCredentials(fort: string): Promise<MobileServiceCredentials | null> {
  if (!isTauri()) return null;
  return invokeTauri<MobileServiceCredentials | null>('get_mobile_service_credentials', { fort });
}

export async function discoverFort(fortUrl: string): Promise<FortDiscovery> {
  return invokeTauri('discover_fort', { fortUrl });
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
  return invokeTauri('start_fort_login', {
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
  return invokeTauri('start_oidc_login', {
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
  return invokeTauri('complete_oidc_callback', { fort, callbackUrl });
}

export async function checkOidcSession(
  fort: string,
): Promise<{ authenticated: boolean; expires_at?: string | null; identity?: OidcSessionView['identity'] }> {
  if (!isTauri()) return { authenticated: false };
  return invokeTauri('check_oidc_session', { fort });
}

export async function oidcLogout(fort: string): Promise<void> {
  if (!isTauri()) return;
  await invokeTauri('oidc_logout', { fort });
}

export function openOidcUrl(url: string): void {
  if (window.WorkFortAndroid) {
    window.WorkFortAndroid.openCustomTab(url);
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export function startAndroidNotifications(serverUrl: string, sessionToken: string, fortName: string): void {
  window.WorkFortAndroid?.startNotificationService(serverUrl, sessionToken, fortName);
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
  return window.WorkFortAndroid?.consumePendingCallbackUrl() ?? '';
}

export function consumePendingRoute(): string {
  return window.WorkFortAndroid?.consumePendingRoute() ?? '';
}

interface ProxyHttpResponse {
  status: number;
  content_type: string;
  body: string;
}

let shimsInstalled = false;
let wsProxyPort = 0;

function shouldProxyPath(pathname: string): boolean {
  return pathname.startsWith('/api/') || /^\/forts\/[^/]+\/api\//.test(pathname);
}

/**
 * Installs Tauri/Android WebView shims:
 * - Routes non-GET same-origin API calls through Tauri's `proxy_http` command
 *   because Android `shouldInterceptRequest` drops request bodies.
 * - Rewrites `ws(s)://tauri.localhost/forts/...` WebSocket URLs to the Rust
 *   loopback WebSocket proxy (`ws://127.0.0.1:<port>`).
 */
export function installTauriShims(): void {
  syncAndroidHourCycle();
  initDictation();
  if (shimsInstalled || !isTauri()) return;
  shimsInstalled = true;

  void invokeTauri<number>('get_ws_proxy_port')
    .then((port) => {
      if (port > 0) wsProxyPort = port;
    })
    .catch(() => {});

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

    if (
      parsed.origin === window.location.origin &&
      shouldProxyPath(parsed.pathname) &&
      method !== 'GET' &&
      method !== 'HEAD'
    ) {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      const contentType = headers.get('Content-Type') ?? headers.get('content-type');
      let body: string | null = null;
      if (init?.body !== undefined && init.body !== null) {
        if (typeof init.body === 'string') {
          body = init.body;
        } else if (init.body instanceof URLSearchParams) {
          body = init.body.toString();
        } else {
          body = await new Response(init.body).text();
        }
      } else if (input instanceof Request) {
        const cloned = input.clone();
        const text = await cloned.text();
        body = text.length > 0 ? text : null;
      }

      const query = parsed.search.startsWith('?') ? parsed.search.slice(1) : null;
      const res = await invokeTauri<ProxyHttpResponse>('proxy_http', {
        method,
        path: parsed.pathname,
        query: query || null,
        body,
        contentType,
      });

      return new Response(res.body, {
        status: res.status,
        headers: { 'Content-Type': res.content_type || 'application/octet-stream' },
      });
    }

    return nativeFetch(input, init);
  };

  const NativeWebSocket = window.WebSocket;
  const WrappedWebSocket = function (
    this: WebSocket,
    url: string | URL,
    protocols?: string | string[],
  ) {
    let target = typeof url === 'string' ? url : url.toString();
    try {
      const parsed = new URL(target, window.location.href);
      if (
        wsProxyPort > 0 &&
        (parsed.protocol === 'ws:' || parsed.protocol === 'wss:') &&
        parsed.hostname === 'tauri.localhost' &&
        parsed.pathname.startsWith('/forts/')
      ) {
        target = `ws://127.0.0.1:${wsProxyPort}${parsed.pathname}${parsed.search}`;
      }
    } catch {
      // Leave unparseable URL unchanged so NativeWebSocket reports the standard error.
    }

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
