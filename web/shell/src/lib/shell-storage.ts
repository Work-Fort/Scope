// SPDX-License-Identifier: Apache-2.0
/**
 * Where the shell keeps its own settings. Use it instead of `localStorage`.
 *
 * In a browser this is `localStorage`. An app's host has a new
 * origin at each launch, so `localStorage` would be empty every time: there the
 * settings are read from the host once, before the shell starts, and every
 * change is written to it at once. Not for secrets.
 */
import { hostHas, invokeHost, loopbackHost } from './host';

const READ = 'get_shell_preferences';
const WRITE = 'set_shell_preferences';
const READ_TIMEOUT_MS = 3000;
const RETRY_MS = 2000;
const MAX_RETRIES = 5;
/** Well under what the host takes, so that it never refuses a change for its size. */
const MAX_VALUE_LENGTH = 64 * 1024;

/**
 * What `index.html` needs before the host can answer. Kept in `sessionStorage` too, for
 * the next load of the page in this window.
 */
const FIRST_PAINT = ['wf-theme', 'wf-void-theme'];

function keepForFirstPaint(key: string): void {
  if (!FIRST_PAINT.includes(key)) return;
  try {
    const value = values!.get(key);
    if (value === undefined) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    // No storage: the next page starts with the default theme.
  }
}

/** The host's settings; null while `localStorage` is used. */
let values: Map<string, string> | null = null;
/** Changes that the host doesn't have yet; null deletes a key. */
let unsent = new Map<string, string | null>();
let sending = false;
let failures = 0;
let retry: ReturnType<typeof setTimeout> | undefined;

/**
 * Loads the host's settings. Await it before any module reads one. If the host
 * doesn't answer, the shell starts with its defaults, and changes are still sent.
 */
export async function loadShellStorage(): Promise<void> {
  if (values || !loopbackHost() || !hostHas(READ) || !hostHas(WRITE)) return;
  const stored = await Promise.race([
    invokeHost<{ preferences?: Record<string, unknown> } | null>(READ).catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), READ_TIMEOUT_MS)),
  ]);
  if (!stored) console.error('Your settings could not be loaded');
  values = new Map(
    Object.entries(stored?.preferences ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string'),
  );
  // Without an answer, what is kept stays as it is.
  if (stored) FIRST_PAINT.forEach(keepForFirstPaint);
  window.addEventListener('pagehide', () => void flush(true));
}

/** Sends what the host doesn't have: one request at a time, so that the last change wins. */
async function flush(leaving = false): Promise<void> {
  if (unsent.size === 0 || (sending && !leaving)) return;
  clearTimeout(retry);
  const batch = unsent;
  unsent = new Map();
  sending = true;
  try {
    await invokeHost(WRITE, { changes: Object.fromEntries(batch) });
    failures = 0;
  } catch (e) {
    // Newer changes stay in front of these.
    unsent = new Map([...batch, ...unsent]);
    if (++failures > MAX_RETRIES) {
      // The next change tries again.
      failures = 0;
      console.error('Your settings could not be saved:', e);
    } else {
      retry = setTimeout(() => void flush(), RETRY_MS);
    }
    return;
  } finally {
    sending = false;
  }
  void flush();
}

function change(key: string, value: string | null): void {
  if (value !== null && value.length > MAX_VALUE_LENGTH) throw new RangeError('This setting is too large');
  if ((values!.get(key) ?? null) === value) return;
  if (value === null) values!.delete(key);
  else values!.set(key, value);
  keepForFirstPaint(key);
  unsent.set(key, value);
  void flush();
}

/** `localStorage` is null in an Android WebView without DOM storage: the window of `sudo` requests. */
export const shellStorage = {
  /** Whether the app's host keeps the settings, and not the browser. */
  onHost: (): boolean => values !== null,
  getItem(key: string): string | null {
    if (values) return values.get(key) ?? null;
    return typeof localStorage === 'undefined' ? null : (localStorage?.getItem(key) ?? null);
  },
  /** May throw, as `localStorage` does: too large, full or blocked. */
  setItem(key: string, value: string): void {
    if (values) change(key, value);
    else localStorage?.setItem(key, value);
  },
  /** The keys that start with `prefix`. */
  keys(prefix: string): string[] {
    const all = values ? [...values.keys()] : typeof localStorage === 'undefined' ? [] : Object.keys(localStorage ?? {});
    return all.filter((key) => key.startsWith(prefix));
  },
  removeItem(key: string): void {
    if (values) change(key, null);
    else localStorage?.removeItem(key);
  },
};
