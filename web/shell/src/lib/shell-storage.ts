// SPDX-License-Identifier: Apache-2.0
/**
 * Where the shell keeps its own settings. Nothing of them is ever kept in the browser.
 *
 * The app's host has them in its database, and `scope-server` has those of each
 * signed-in user in its own. They are read once, before the shell starts, and every change
 * is sent at once. Without either, as in the windows that approve something or before the
 * sign-in, they last as long as the page. Not for secrets.
 *
 * The colour scheme and the preset are also in the page as it is served
 * (`go/scope/internal/server/shellpreferences.go`), for the first frame.
 */
import { hostHas, invokeHost, loopbackHost } from './host';

const READ = 'get_shell_preferences';
const WRITE = 'set_shell_preferences';
const PATH = '/api/shell-preferences';
const READ_TIMEOUT_MS = 3000;
const RETRY_MS = 2000;
const MAX_RETRIES = 5;
/** Well under what the host takes, so that it never refuses a change for its size. */
const MAX_VALUE_LENGTH = 64 * 1024;

type Changes = Record<string, string | null>;
interface Backend {
  /** Null: nobody is signed in. */
  read(): Promise<unknown>;
  /** False: nobody is signed in any more. */
  write(changes: Changes): Promise<boolean>;
}

const app: Backend = {
  read: () => invokeHost(READ),
  write: async (changes) => {
    await invokeHost(WRITE, { changes });
    return true;
  },
};

const server: Backend = {
  read: async () => {
    const res = await fetch(PATH);
    if (res.status === 401) return null;
    if (!res.ok) throw new Error(`${PATH}: ${res.status}`);
    return res.json();
  },
  write: async (changes) => {
    const body = JSON.stringify({ changes });
    const res = await fetch(PATH, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body,
      // Lets a last write finish when the page goes away. Browsers allow 64 KiB.
      keepalive: body.length < 16_000,
    });
    if (res.status === 401) return false;
    if (!res.ok) throw new Error(`${PATH}: ${res.status}`);
    return true;
  },
};

let values = new Map<string, string>();
/** Who keeps the changes; null while nobody does. */
let backend: Backend | null = null;
/** Whether this page ever had a signed-in user's settings. */
let hadUser = false;
/** Changes that the backend doesn't have yet; null deletes a key. */
let unsent = new Map<string, string | null>();
let sending = false;
let failures = 0;
let retry: ReturnType<typeof setTimeout> | undefined;
let leaving = false;

function keepIn(next: Backend): void {
  backend = next;
  hadUser = true;
  if (leaving) return;
  leaving = true;
  window.addEventListener('pagehide', () => void flush(true));
}

/** The saved settings; null when nobody is signed in. Rejects when they can't be read. */
async function settingsAt(from: Backend): Promise<Map<string, string> | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('no answer')), READ_TIMEOUT_MS);
  });
  const answer = await Promise.race([from.read(), late]).finally(() => clearTimeout(timer));
  if (answer === null) return null;
  const saved = (answer as { preferences?: unknown }).preferences;
  if (!saved || typeof saved !== 'object') throw new Error('not settings');
  return new Map(Object.entries(saved).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

/**
 * Loads the saved settings. Await it before any module reads one. Without an
 * answer, the shell starts with its defaults, and changes are still sent.
 */
export async function loadShellStorage(): Promise<void> {
  if (backend) return;
  const from = loopbackHost() && hostHas(READ) && hostHas(WRITE) ? app : server;
  try {
    const saved = await settingsAt(from);
    if (!saved) return; // see shellStorageSignedIn
    values = saved;
  } catch {
    console.error('Your settings could not be loaded');
  }
  keepIn(from);
}

/** The one place that loads the page again; tests replace it. */
export const again = { load: (): void => window.location.reload() };

/**
 * Call it when a user is found signed in, and with `anew` after a sign-in on this page. The
 * shell's modules have read their settings by then, so a user who has any gets a new page.
 * False: that page is coming.
 */
export async function shellStorageSignedIn(anew = false): Promise<boolean> {
  // The app's settings don't depend on a sign-in.
  if (loopbackHost() || (backend && !anew)) return true;
  if (hadUser) {
    // It may be somebody else now, who must not get what is left of the user before.
    backend = null;
    unsent.clear();
    again.load();
    return false;
  }
  const saved = await settingsAt(server).catch(() => new Map<string, string>());
  if (!saved) return true;
  if (saved.size > 0) {
    unsent.clear();
    again.load();
    return false;
  }
  keepIn(server);
  void flush();
  return true;
}

/** Sends what the backend doesn't have: one request at a time, so that the last change wins. */
async function flush(last = false): Promise<void> {
  if (!backend || unsent.size === 0 || (sending && !last)) return;
  clearTimeout(retry);
  const batch = unsent;
  unsent = new Map();
  sending = true;
  try {
    if (!(await backend.write(Object.fromEntries(batch)))) {
      // The session ended: what comes now is nobody's.
      backend = null;
      unsent.clear();
      return;
    }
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
  if ((values.get(key) ?? null) === value) return;
  if (value === null) values.delete(key);
  else values.set(key, value);
  unsent.set(key, value);
  void flush();
}

export const shellStorage = {
  getItem: (key: string): string | null => values.get(key) ?? null,
  /** Throws when the value is too large. */
  setItem: (key: string, value: string): void => change(key, value),
  /** The keys that start with `prefix`. */
  keys: (prefix: string): string[] => [...values.keys()].filter((key) => key.startsWith(prefix)),
  removeItem: (key: string): void => change(key, null),
};
