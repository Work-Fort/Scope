// SPDX-License-Identifier: Apache-2.0
/**
 * What the shell runs in, and how it reaches that host's native side. The
 * contract with the host is `docs/frontend/host-bridge.md`.
 *
 * - Loopback host (the Go core): native code sets `window.__WORKFORT_HOST__`
 *   before the page's scripts run. HTTP and WebSockets are real, on the page's
 *   own origin; commands go to `POST /_host/invoke`.
 * - Tauri: commands go through Tauri's IPC. `installTauriShims` (`mobile.ts`)
 *   routes HTTP and WebSockets.
 * - Browser: no host.
 *
 * Nothing here approves, signs or reads a secret, and no command for that may
 * be added: every service UI runs in this page, with the same rights.
 */

export const HOST_VERSION = 1;

/** What `window.__WORKFORT_HOST__` shows once the shell has started. */
export interface WorkFortHost {
  readonly version: typeof HOST_VERSION;
  readonly transport: 'loopback';
  readonly platform: 'android' | 'desktop';
  /** The commands that this host answers. */
  readonly capabilities: readonly string[];
  /** The app store that the app was built for, if any. */
  readonly store?: 'play';
}

/** What native code sets. {@link startHost} takes it and keeps the token out of the page's reach. */
export interface WorkFortHostBoot extends WorkFortHost {
  /** The page token of this launch. */
  readonly token: string;
  /** The system's clock format, when native code knows it. */
  readonly hourCycle?: 'h12' | 'h23';
  /** The sign-in callback that started the app. For the first page of a launch only. */
  readonly pendingCallbackUrl?: string;
  /** The route of the notification that started the app. For the first page of a launch only. */
  readonly pendingRoute?: string;
}

declare global {
  interface Window {
    __WORKFORT_HOST__?: WorkFortHost;
  }
}

const INVOKE_PATH = '/_host/invoke';
const TOKEN_HEADER = 'X-Workfort-Loopback';
const PROTOCOL = 'workfort-loopback';
const TOKEN_PROTOCOL = 'workfort-token.';

interface Loopback {
  readonly info: WorkFortHost;
  readonly hourCycle?: 'h12' | 'h23';
  pendingCallbackUrl: string;
  pendingRoute: string;
}

let loopback: Loopback | null = null;

function parseBoot(raw: unknown): WorkFortHostBoot | null {
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Partial<WorkFortHostBoot>;
  const valid =
    b.version === HOST_VERSION &&
    b.transport === 'loopback' &&
    (b.platform === 'android' || b.platform === 'desktop') &&
    typeof b.token === 'string' && b.token !== '' &&
    Array.isArray(b.capabilities) && b.capabilities.every((c) => typeof c === 'string');
  return valid ? (b as WorkFortHostBoot) : null;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * Takes over from native code. Call it before anything else in the page makes a
 * request. Does nothing in Tauri and in the browser.
 */
export function startHost(): void {
  if (loopback || typeof window === 'undefined' || window.__WORKFORT_HOST__ === undefined) return;
  const boot = parseBoot(window.__WORKFORT_HOST__);
  delete window.__WORKFORT_HOST__;
  if (!boot) {
    console.error('This version of the shell does not know this host');
    return;
  }
  const info: WorkFortHost = Object.freeze({
    version: HOST_VERSION,
    transport: 'loopback',
    platform: boot.platform,
    capabilities: Object.freeze([...boot.capabilities]),
    ...(boot.store === 'play' ? { store: boot.store } : {}),
  });
  loopback = {
    info,
    hourCycle: boot.hourCycle === 'h12' || boot.hourCycle === 'h23' ? boot.hourCycle : undefined,
    pendingCallbackUrl: text(boot.pendingCallbackUrl),
    pendingRoute: text(boot.pendingRoute),
  };
  authorizeRequests(boot.token);
  Object.defineProperty(window, '__WORKFORT_HOST__', { value: info, configurable: true, enumerable: true });
}

/** Adds the page token to the page's own requests, and to no others. */
function authorizeRequests(token: string): void {
  const own = (url: string | URL): boolean => {
    try {
      const u = new URL(url, window.location.href);
      return u.host === window.location.host && /^(http|ws):$/.test(u.protocol);
    } catch {
      return false;
    }
  };

  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : undefined;
    if (!own(request?.url ?? String(input))) return nativeFetch(input, init);
    const headers = new Headers(init?.headers ?? request?.headers);
    headers.set(TOKEN_HEADER, token);
    return nativeFetch(input, { ...init, headers });
  };

  const { open } = XMLHttpRequest.prototype;
  XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    (open as (...args: unknown[]) => void).call(this, method, url, ...rest);
    if (own(url)) this.setRequestHeader(TOKEN_HEADER, token);
  } as typeof open;

  // A page can't set headers on a WebSocket, so the token is a subprotocol.
  const NativeWebSocket = window.WebSocket;
  window.WebSocket = class WebSocket extends NativeWebSocket {
    constructor(url: string | URL, protocols: string | string[] = []) {
      const asked = [protocols].flat();
      super(url, own(url) ? [PROTOCOL, TOKEN_PROTOCOL + token, ...asked] : asked);
    }
  };
}

/** The loopback host the shell runs in, if it does. */
export const loopbackHost = (): Readonly<Loopback> | null => loopback;

/** True in the Tauri app. Its commands, shims and events exist only there. */
export function isTauri(): boolean {
  return !loopback && typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

/**
 * True in every WorkFort app, whatever hosts it: native code keeps the sign-in,
 * and links open in the system's browser. False in a browser.
 */
export const isNativeApp = (): boolean => Boolean(loopback) || isTauri();

/** Whether the app answers `command`. Tauri answers all that the shell knows. */
export const hostHas = (command: string): boolean =>
  loopback ? loopback.info.capabilities.includes(command) : isTauri();

/** Runs a command of the app. Rejects with a sentence, or with an error when there is no app. */
export async function invokeHost<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!loopback) {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke<T>(command, args);
  }
  const body = JSON.stringify({ command, args: args ?? {} });
  const res = await window.fetch(INVOKE_PATH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    // Lets a last write finish when the page goes away. Browsers allow 64 KiB.
    keepalive: body.length < 16_000,
  });
  const answer: unknown = await res.json().catch(() => null);
  if (res.ok) return answer as T;
  throw text((answer as { error?: unknown } | null)?.error) || `The app refused this (${res.status})`;
}

/** The sign-in callback that started the app, once. */
export function takePendingCallbackUrl(): string {
  const url = loopback?.pendingCallbackUrl ?? '';
  if (loopback) loopback.pendingCallbackUrl = '';
  return url;
}

/** The route that the app was started with, once. */
export function takePendingRoute(): string {
  const route = loopback?.pendingRoute ?? '';
  if (loopback) loopback.pendingRoute = '';
  return route;
}
