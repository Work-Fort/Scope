/**
 * Remembers the user's last shallow location (fort, service and top-level
 * view, e.g. `/forts/home/chat?channel=scope`) across quits and crashes, so the
 * next launch opens there instead of the first service.
 *
 * - Stored in `localStorage` (`wf-last-location-v1`) on every platform, and in
 *   the Tauri app also in a crash-safe file (`last-location.json`, written with
 *   an atomic rename by `src-tauri/src/last_location.rs`): WebKitGTK hard exits
 *   and Android process kills can drop `localStorage` writes.
 * - Only shallow state is kept: one-shot jump parameters (`seq`, `message_id`,
 *   `messageId`, `install`) are stripped, so a restart never replays a jump to
 *   a message.
 * - Written from a history observer ({@link installLocationPersistence}); MFEs
 *   only need to keep their URL up to date with `history.pushState` /
 *   `replaceState` (docs/frontend/service-contract.md).
 */

export const LAST_LOCATION_STORAGE_KEY = 'wf-last-location-v1';

export interface LastLocation {
  version: 1;
  /** Fort the user was in last. */
  lastFort: string;
  /** Per fort: shallow sub-route starting with `/` (`/chat?channel=ops`, `/nexus#/vms`). */
  perFort: Record<string, string>;
  /** Milliseconds since the epoch; picks the newer of the two stores. */
  updatedAt?: number;
}

/** Query parameters that address a one-shot target and are never persisted. */
export const ONE_SHOT_LOCATION_PARAMS = ['seq', 'message_id', 'messageId', 'install'];

const FORT_PATH = /^\/forts\/([^/?#]+)(\/[^?#]*)?$/;

/**
 * Turns a page location into `{ fort, subRoute }`, or null when it is not a
 * shallow location worth restoring (`/`, a bare `/forts/<fort>`, other paths).
 */
export function toShallowLocation(
  pathname: string,
  search = '',
  hash = '',
): { fort: string; subRoute: string } | null {
  const match = FORT_PATH.exec(pathname);
  if (!match) return null;
  const fort = match[1];
  const path = (match[2] ?? '')
    .replace(/\/+$/, '')
    // The seq of a chat permalink is a one-shot jump too.
    .replace(/^(\/chat\/c\/[^/]+)\/[^/]+$/, '$1');
  if (!fort || !path || path === '/') return null;
  const params = new URLSearchParams(search);
  for (const key of ONE_SHOT_LOCATION_PARAMS) params.delete(key);
  const query = params.toString();
  const cleanHash = hash === '#' ? '' : hash;
  return { fort, subRoute: `${path}${query ? `?${query}` : ''}${cleanHash}` };
}

function isSubRoute(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && value.length < 2048;
}

/** Validates a stored value; returns null when it is unusable. */
export function parseLastLocation(raw: unknown): LastLocation | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const v = value as Record<string, unknown>;
  if (v.version !== 1 || typeof v.lastFort !== 'string') return null;
  const perFort: Record<string, string> = {};
  if (v.perFort && typeof v.perFort === 'object') {
    for (const [fort, sub] of Object.entries(v.perFort as Record<string, unknown>)) {
      if (fort && isSubRoute(sub)) {
        // Re-sanitize: never restore a one-shot target, whatever was stored.
        const url = new URL(sub, 'http://x');
        const shallow = toShallowLocation(`/forts/${fort}${url.pathname}`, url.search, url.hash);
        if (shallow) perFort[fort] = shallow.subRoute;
      }
    }
  }
  return {
    version: 1,
    lastFort: v.lastFort,
    perFort,
    ...(typeof v.updatedAt === 'number' ? { updatedAt: v.updatedAt } : {}),
  };
}

let current: LastLocation | null = null;

function readLocalStorage(): LastLocation | null {
  try {
    return parseLastLocation(window.localStorage.getItem(LAST_LOCATION_STORAGE_KEY));
  } catch {
    return null;
  }
}

function isTauri(): boolean {
  return typeof window !== 'undefined' && Boolean(window.__TAURI_INTERNALS__);
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core');
  return invoke<T>(cmd, args);
}

/** The saved location (after {@link hydrateLastLocation}, or from `localStorage`). */
export function getLastLocation(): LastLocation | null {
  if (!current) current = readLocalStorage();
  return current;
}

/** Saved sub-route for `fort`, if any. */
export function savedSubRoute(fort: string): string | null {
  return getLastLocation()?.perFort[fort] ?? null;
}

/**
 * Loads the saved location before the app renders. In the Tauri app the
 * crash-safe file is read too (with a short timeout); the newer value wins.
 */
export async function hydrateLastLocation(timeoutMs = 1500): Promise<void> {
  const local = readLocalStorage();
  let file: LastLocation | null = null;
  if (isTauri()) {
    file = await Promise.race([
      invoke<unknown>('get_last_location').then(parseLastLocation, () => null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
  }
  if (local && file) {
    current = (file.updatedAt ?? 0) >= (local.updatedAt ?? 0) ? file : local;
  } else {
    current = file ?? local;
  }
}

function store(next: LastLocation | null): void {
  current = next;
  try {
    if (next) window.localStorage.setItem(LAST_LOCATION_STORAGE_KEY, JSON.stringify(next));
    else window.localStorage.removeItem(LAST_LOCATION_STORAGE_KEY);
  } catch {
    // Storage full or disabled: the Tauri file still has it.
  }
  if (isTauri()) {
    const value = next ?? { version: 1, lastFort: '', perFort: {}, updatedAt: Date.now() };
    void invoke<void>('set_last_location', { location: value }).catch(() => {});
  }
}

/**
 * Records a page location; ignores locations that aren't shallow fort routes
 * and values equal to the stored one (deduplicated by exact value). Returns true when it stored something.
 */
export function recordLocation(pathname: string, search = '', hash = ''): boolean {
  const shallow = toShallowLocation(pathname, search, hash);
  if (!shallow) return false;
  const prev = getLastLocation();
  if (prev?.lastFort === shallow.fort && prev.perFort[shallow.fort] === shallow.subRoute) return false;
  const next: LastLocation = {
    version: 1,
    lastFort: shallow.fort,
    perFort: { ...(prev?.perFort ?? {}), [shallow.fort]: shallow.subRoute },
    updatedAt: Date.now(),
  };
  store(next);
  return true;
}

/** Forgets a fort's saved location (sign-out). */
export function clearFortLocation(fort: string): void {
  const prev = getLastLocation();
  if (!prev || !(fort in prev.perFort || prev.lastFort === fort)) return;
  const perFort = { ...prev.perFort };
  delete perFort[fort];
  const next: LastLocation = {
    version: 1,
    lastFort: prev.lastFort === fort ? '' : prev.lastFort,
    perFort,
    updatedAt: Date.now(),
  };
  store(next);
}

let enabled = false;

/**
 * Turns recording on or off. The shell enables it once the fort is signed in,
 * set up and its services are known, so boot redirects (sign-in, setup, the
 * fort index) never overwrite the saved location before it is restored.
 * Enabling records the current location right away.
 */
export function setLocationPersistenceEnabled(on: boolean): void {
  enabled = on;
  if (on && typeof window !== 'undefined') recordCurrent();
}

function recordCurrent(): void {
  if (!enabled) return;
  const { pathname, search, hash } = window.location;
  recordLocation(pathname, search, hash);
}

let installed = false;

/**
 * Observes the page URL: wraps `history.pushState` / `replaceState`
 * (transparently) and listens to `popstate` / `hashchange`. Safe to call more
 * than once.
 */
export function installLocationPersistence(win: Window = window): void {
  if (installed) return;
  installed = true;
  const history = win.history;
  const wrap = (name: 'pushState' | 'replaceState') => {
    const original = history[name];
    history[name] = function (this: History, ...args: Parameters<History['pushState']>) {
      const result = original.apply(this, args);
      try {
        recordCurrent();
      } catch {
        // Never break navigation.
      }
      return result;
    };
  };
  wrap('pushState');
  wrap('replaceState');
  win.addEventListener('popstate', recordCurrent);
  win.addEventListener('hashchange', recordCurrent);
}

/** Test helper: forget the in-memory state. */
export function resetLastLocationForTests(): void {
  current = null;
  enabled = false;
}
