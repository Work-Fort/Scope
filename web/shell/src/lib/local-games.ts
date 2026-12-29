// SPDX-License-Identifier: Apache-2.0
/**
 * Projects' services on Local WorkFort. They open at `http://<label>.localhost:<port>`, and
 * not every browser handles such addresses safely, so Scope lets Pylon check a
 * browser (`workfort.pylon.v1`, `browser_check.proto`) before the first
 * service opens in it. There is no weaker fallback: a browser that fails isn't used.
 */
import {
  AppAccessErrorSchema,
  BrowserCheckState,
  CreateBrowserCheckRequestSchema,
  CreateBrowserCheckResponseSchema,
  fromWireJson,
  GetBrowserCheckResponseSchema,
  toWireJson,
  type BrowserCheck,
} from '@workfort/proto';
import { create, type JsonValue } from '@bufbuild/protobuf';
import { AppLaunchError } from './app-launch-error';
import { LOCAL_FORT } from './local-onboarding';
import { isDesktopApp, localGames, localOpenGame, type LocalBrowser } from './mobile';
import { stripNulls } from './wire';
import { shellStorage } from './shell-storage';

const REQUEST_TIMEOUT_MS = 15_000;
const POLL_MS = 1000;
/** Pylon ends a check after 60 seconds. */
const MAX_POLLS = 70;
const STORAGE_KEY = 'wf-local-games-browsers';

/** Whether services of `fort` open through Local WorkFort's own port. */
export const opensLocally = (fort: string): boolean => fort === LOCAL_FORT && isDesktopApp();

// --- Which browser -----------------------------------------------------------

/** Browsers that passed the check, and the one the user picked over the default in an earlier version. */
interface Remembered {
  passed: string[];
  chosen?: string;
}

function remembered(): Remembered {
  try {
    const r = JSON.parse(shellStorage.getItem(STORAGE_KEY) ?? '{}');
    return {
      passed: Array.isArray(r.passed) ? r.passed.filter((id: unknown) => typeof id === 'string') : [],
      chosen: typeof r.chosen === 'string' ? r.chosen : undefined,
    };
  } catch {
    return { passed: [] };
  }
}

function remember(id: string): void {
  const r = remembered();
  const next: Remembered = { passed: [...new Set([...r.passed, id])], chosen: r.chosen };
  try {
    shellStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Restricted webviews: the check runs again next time.
  }
}

/** A browser that failed Pylon's check. */
export class BrowserUnfitError extends AppLaunchError {
  constructor(
    /** Undefined when the default browser isn't one Scope knows. */
    readonly browser: LocalBrowser | undefined,
    /** Why, as Pylon's codes. Empty when the check never finished. */
    readonly failures: string[],
  ) {
    super('browser_unfit');
  }
}

// --- Pylon -------------------------------------------------------------------

async function askPylon(fort: string, path: string, init: RequestInit): Promise<JsonValue> {
  let res: Response;
  let body: unknown;
  try {
    res = await fetch(`/forts/${encodeURIComponent(fort)}/api${path}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...init,
    });
    body = await res.json().catch(() => null);
  } catch {
    throw new AppLaunchError('unreachable');
  }
  if (res.ok) return stripNulls(body) as JsonValue;
  let code = '';
  try {
    code = fromWireJson(AppAccessErrorSchema, stripNulls(body)).code;
  } catch {
    // Not an AppAccessError.
  }
  if (!code) {
    if (res.status === 401) code = 'signed_out';
    else if (res.status >= 502 && res.status <= 504) code = 'unreachable';
  }
  throw new AppLaunchError(code);
}

const sendJson = (method: string, body: JsonValue): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

function decoded(read: () => BrowserCheck | undefined): BrowserCheck {
  let check: BrowserCheck | undefined;
  try {
    check = read();
  } catch {
    // Reported below.
  }
  if (!check) throw new AppLaunchError('');
  return check;
}

const running = (c: BrowserCheck) =>
  c.state === BrowserCheckState.PENDING || c.state === BrowserCheckState.RUNNING;

/** Opens `url` in `browser`, or in the default one. The app checks the address. */
export async function openGameUrl(url: string, browser: LocalBrowser | undefined): Promise<void> {
  await localOpenGame(url, browser?.id).catch(() => {
    throw new AppLaunchError('browser_failed');
  });
}

/** Opens the check page and waits for Pylon's verdict. */
async function check(fort: string, browser: LocalBrowser | undefined): Promise<BrowserCheck> {
  const request = toWireJson(CreateBrowserCheckRequestSchema, create(CreateBrowserCheckRequestSchema));
  const made = await askPylon(fort, '/browser-checks', sendJson('POST', request));
  let now = decoded(() => fromWireJson(CreateBrowserCheckResponseSchema, made).check);
  await openGameUrl(now.url, browser);
  for (let n = 0; n < MAX_POLLS && running(now); n++) {
    await new Promise((done) => setTimeout(done, POLL_MS));
    const read = await askPylon(fort, `/browser-checks/${encodeURIComponent(now.id)}`, {});
    now = decoded(() => fromWireJson(GetBrowserCheckResponseSchema, read).check);
  }
  return now;
}

/** Where Local WorkFort's services open, and in which browser. */
export interface LocalBrowserReady {
  port: number;
  /** Undefined for a default browser Scope doesn't know. */
  browser: LocalBrowser | undefined;
}

/**
 * The port and a browser that can open services on it: one picked in an
 * earlier version of the app, else the default. A browser is checked before it
 * is first used. Throws a {@link BrowserUnfitError} when it fails.
 */
export async function readyBrowser(fort: string): Promise<LocalBrowserReady> {
  const now = await localGames().catch(() => {
    throw new AppLaunchError('');
  });
  if (!now.ready || now.port === null) throw new AppLaunchError('local_not_ready');
  const { port } = now;
  const find = (id: string | null | undefined) => now.browsers.find((b) => b.id === id);
  const { passed, chosen } = remembered();
  const browser = find(chosen) ?? find(now.default_browser);
  if (browser && passed.includes(browser.id)) return { port, browser };

  const result = await check(fort, browser);
  if (result.state !== BrowserCheckState.PASSED) throw new BrowserUnfitError(browser, result.failures);
  // An unknown default can change without Scope noticing: check it every time.
  if (browser) remember(browser.id);
  return { port, browser };
}
