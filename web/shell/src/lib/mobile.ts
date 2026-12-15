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
    __WORKFORT_TIME_ZONE__?: string;
    /**
     * Desktop/Android media helper: maps a same-origin signed Sharkfin media
     * URL (`/forts/{fort}/api/{service}/media/{att_id}?exp&sig`) to the Rust
     * loopback media proxy so video and audio stream and seek. Returns other
     * URLs unchanged. Absent outside the Tauri app.
     */
    WorkFortMedia?: { resolveUrl: (url: string) => string };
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

/** Tauri on a desktop OS (Linux/macOS/Windows), not the Android app. */
export function isTauriDesktop(): boolean {
  return isTauri() && !isAndroid();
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
  } else if (isTauri()) {
    // Desktop: hand off to the system browser; the loopback listener brings the
    // callback back. On failure keep the manual paste fallback usable.
    void invokeTauri<void>('open_external_url', { url }).catch(() => {
      window.open(url, '_blank', 'noopener,noreferrer');
    });
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

/** Stops the desktop OIDC loopback listener (sign-in cancelled). */
export async function cancelOidcLoopback(): Promise<void> {
  if (!isTauri() || isAndroid()) return;
  await invokeTauri<void>('cancel_oidc_loopback').catch(() => {});
}

/** Tauri event names emitted by the desktop Rust side. */
export const OIDC_CALLBACK_EVENT = 'workfort://oidc-callback';
export const DESKTOP_NOTIFICATION_EVENT = 'workfort://notification';
/** Emitted with the ids of notifications whose messages were read in Sharkfin. */
export const DESKTOP_NOTIFICATIONS_READ_EVENT = 'workfort://notifications-read';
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
}): Promise<void> {
  if (!isTauriDesktop()) return;
  await invokeTauri<void>('show_desktop_notification', {
    title: params.title,
    body: params.body ?? null,
    route: params.route ?? null,
  });
}

export interface DesktopNotificationPayload {
  /** Local store row id, as in `/api/notifications`; null if storing it failed. */
  id?: number | null;
  service: string;
  title: string;
  body?: string | null;
  urgency: 'passive' | 'active';
  route?: string | null;
  channel?: string | null;
  from?: string | null;
  created_at: string;
}

/** Subscribes to a Tauri event; returns an unlisten function (no-op outside Tauri). */
export async function listenTauri<T>(event: string, handler: (payload: T) => void): Promise<() => void> {
  if (!isTauri()) return () => {};
  const { listen } = await import('@tauri-apps/api/event');
  return listen<T>(event, (e) => handler(e.payload));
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
let shimsReady: Promise<void> = Promise.resolve();

function shouldProxyPath(pathname: string): boolean {
  return pathname.startsWith('/api/') || /^\/forts\/[^/]+\/api\//.test(pathname);
}

/**
 * True when `location` is a Tauri app origin: `tauri://localhost` (Linux
 * WebKitGTK, macOS) or `http(s)://tauri.localhost` (Android, Windows).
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

/** Header carrying the loopback media proxy's per-launch upload secret. */
export const MEDIA_SECRET_HEADER = 'x-workfort-media-secret';

export interface MediaProxyInfo {
  /** Loopback port; 0 while unknown or not running. */
  port: number;
  secret: string;
}

const mediaProxy: MediaProxyInfo = { port: 0, secret: '' };

const SIGNED_MEDIA_PATH = /^\/forts\/[^/]+\/api\/[^/]+\/media\/[A-Za-z0-9_-]+$/;
const UPLOAD_PATH = /^\/forts\/[^/]+\/api\/[^/]+\/api\/v1\/channels\/[^/]+\/attachments$/;

/** The raw `?query` of `url` exactly as written (no re-encoding), or ''. */
export function rawQuery(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) return '';
  const hash = url.indexOf('#', q);
  return hash < 0 ? url.slice(q) : url.slice(q, hash);
}

function hasParam(query: string, key: string): boolean {
  return query
    .slice(1)
    .split('&')
    .some((pair) => pair.startsWith(`${key}=`) && pair.length > key.length + 1);
}

type AppLocation = { href: string; protocol: string; hostname: string; host: string };

function appOriginPath(target: string, location: AppLocation): string | null {
  if (!isTauriOrigin(location)) return null;
  let parsed: URL;
  try {
    parsed = new URL(target, location.href);
  } catch {
    return null;
  }
  return isSameAppOrigin(parsed, location) ? parsed.pathname : null;
}

/**
 * Rewrites a signed media URL on the app origin
 * (`/forts/{fort}/api/{service}/media/{att_id}?exp=…&sig=…`) to the loopback
 * media proxy, keeping the query byte for byte. Other URLs are unchanged.
 */
export function rewriteMediaUrl(target: string, location: AppLocation, port: number): string {
  if (port <= 0) return target;
  const path = appOriginPath(target, location);
  const query = rawQuery(target);
  if (!path || !SIGNED_MEDIA_PATH.test(path) || !hasParam(query, 'exp') || !hasParam(query, 'sig')) {
    return target;
  }
  return `http://127.0.0.1:${port}${path}${query}`;
}

/**
 * Loopback URL for an attachment upload (`POST …/api/v1/channels/{c}/attachments`)
 * on the app origin, or null for anything else.
 */
export function rewriteUploadUrl(
  target: string,
  method: string,
  location: AppLocation,
  port: number,
): string | null {
  if (port <= 0 || method.toUpperCase() !== 'POST') return null;
  const path = appOriginPath(target, location);
  if (!path || !UPLOAD_PATH.test(path)) return null;
  return `http://127.0.0.1:${port}${path}${rawQuery(target)}`;
}

/**
 * Routes media and uploads through the loopback media proxy:
 * - `XMLHttpRequest` attachment uploads (Sharkfin uses XHR for progress) go
 *   to the loopback with the secret header; the File/Blob/FormData body is
 *   handed to the native XHR untouched.
 * - `src` on `<video>`, `<audio>` and `<source>` (property or `setAttribute`)
 *   is rewritten for signed media so playback streams and seeks.
 * - `window.WorkFortMedia.resolveUrl` exposes the same mapping.
 * Before the port is known everything falls back to the custom protocol.
 */
export function installMediaShims(
  win: Window & typeof globalThis,
  getProxy: () => MediaProxyInfo,
  getLocation: () => AppLocation = () => win.location,
): void {
  const resolveUrl = (url: string): string => rewriteMediaUrl(url, getLocation(), getProxy().port);
  win.WorkFortMedia = { resolveUrl };

  const xhrProto = win.XMLHttpRequest.prototype;
  const nativeOpen = xhrProto.open;
  const nativeSend = xhrProto.send;
  const uploads = new WeakSet<XMLHttpRequest>();
  xhrProto.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    const proxy = getProxy();
    const target = rewriteUploadUrl(String(url), method, getLocation(), proxy.port);
    if (target !== null) uploads.add(this);
    else uploads.delete(this);
    // Keep the caller's arity: open(m, u, undefined) would mean a sync request.
    return (nativeOpen as (...a: unknown[]) => void).call(this, method, target ?? url, ...rest);
  } as typeof xhrProto.open;
  xhrProto.send = function (this: XMLHttpRequest, body?: Document | XMLHttpRequestBodyInit | null) {
    if (uploads.has(this)) this.setRequestHeader(MEDIA_SECRET_HEADER, getProxy().secret);
    return nativeSend.call(this, body);
  };

  const patchSrc = (proto: object | undefined) => {
    if (!proto) return;
    const desc = Object.getOwnPropertyDescriptor(proto, 'src');
    if (!desc?.set || !desc.get) return;
    const set = desc.set;
    Object.defineProperty(proto, 'src', {
      ...desc,
      set(this: Element, value: string) {
        set.call(this, resolveUrl(String(value)));
      },
    });
  };
  patchSrc(win.HTMLMediaElement?.prototype);
  patchSrc(win.HTMLSourceElement?.prototype);

  const nativeSetAttribute = win.Element.prototype.setAttribute;
  win.Element.prototype.setAttribute = function (this: Element, name: string, value: string) {
    if (
      name.toLowerCase() === 'src' &&
      (this instanceof win.HTMLMediaElement || this instanceof win.HTMLSourceElement)
    ) {
      return nativeSetAttribute.call(this, name, resolveUrl(String(value)));
    }
    return nativeSetAttribute.call(this, name, value);
  };
}

/** Serializes a fetch body to text for `proxy_http`; returns the body's implied content type. */
async function bodyToText(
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
  return { text: await res.text(), impliedContentType: res.headers.get('Content-Type') };
}

/**
 * Resolves once the Tauri shims know the WebSocket proxy port (or after a
 * short timeout). Await before the first fort WebSocket connects.
 */
export function tauriShimsReady(): Promise<void> {
  return shimsReady;
}

/**
 * Installs Tauri WebView shims (Android, Linux WebKitGTK, other desktops):
 * - Routes non-GET same-origin API calls through Tauri's `proxy_http` command
 *   because Android `shouldInterceptRequest` drops request bodies and custom
 *   scheme bodies are unreliable across WebKitGTK versions.
 * - Rewrites fort WebSocket URLs on the app origin (`ws://localhost/forts/...`
 *   under `tauri://localhost`, `ws(s)://tauri.localhost/forts/...` on Android)
 *   to the Rust loopback WebSocket proxy (`ws://127.0.0.1:<port>`).
 * - Sends attachment uploads and signed media to the loopback media proxy
 *   (see {@link installMediaShims}).
 */
export function installTauriShims(): void {
  initDictation();
  if (shimsInstalled || !isTauri()) return;
  shimsInstalled = true;

  const portLookup = invokeTauri<number>('get_ws_proxy_port')
    .then((port) => {
      if (port > 0) wsProxyPort = port;
    })
    .catch(() => {});
  const mediaLookup = invokeTauri<MediaProxyInfo>('get_media_proxy')
    .then((info) => {
      if (info && info.port > 0 && info.secret) {
        mediaProxy.port = info.port;
        mediaProxy.secret = info.secret;
      }
    })
    .catch(() => {});
  shimsReady = Promise.race([
    Promise.all([portLookup, mediaLookup]).then(() => {}),
    new Promise<void>((resolve) => setTimeout(resolve, 2000)),
  ]);
  installMediaShims(window, () => mediaProxy);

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

    // Attachment uploads stream through the loopback media proxy: the body
    // (File/Blob/FormData) stays binary instead of going through proxy_http.
    const uploadUrl = rewriteUploadUrl(rawUrl, method, window.location, mediaProxy.port);
    if (uploadUrl) {
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      headers.set(MEDIA_SECRET_HEADER, mediaProxy.secret);
      if (input instanceof Request) {
        return nativeFetch(new Request(uploadUrl, input), { ...init, headers });
      }
      return nativeFetch(uploadUrl, { ...init, method, headers });
    }

    if (
      isSameAppOrigin(parsed, window.location) &&
      shouldProxyPath(parsed.pathname) &&
      method !== 'GET' &&
      method !== 'HEAD'
    ) {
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
