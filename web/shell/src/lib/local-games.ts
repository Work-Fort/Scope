// SPDX-License-Identifier: Apache-2.0
/**
 * Games on Local WorkFort. They open at `http://<label>.localhost:<port>`, and
 * not every browser handles such addresses safely, so Scope lets Pylon check a
 * browser (`workfort.pylon.v1`, `browser_check.proto`) before the first game
 * opens in it. There is no weaker fallback: a browser that fails isn't used.
 */
import {
  AppAccessErrorSchema,
  BrowserCheckState,
  CreateBrowserCheckRequestSchema,
  CreateBrowserCheckResponseSchema,
  CreateRouteRequestSchema,
  fromWireJson,
  GetBrowserCheckResponseSchema,
  ListRoutesResponseSchema,
  RouteAccessMode,
  RouteProtocol,
  toWireJson,
  type BrowserCheck,
} from '@workfort/proto';
import { create, type JsonValue } from '@bufbuild/protobuf';
import type { AppBuild } from './app-launch';
import { AppLaunchError } from './app-launch-error';
import { LOCAL_FORT } from './local-onboarding';
import { isTauriDesktop, localGames, localOpenGame, type LocalBrowser, type LocalGames } from './mobile';
import { createSyncSignal } from './sync-signal';
import { stripNulls } from './wire';

const REQUEST_TIMEOUT_MS = 15_000;
const POLL_MS = 1000;
/** Pylon ends a check after 60 seconds. */
const MAX_POLLS = 70;
const STORAGE_KEY = 'wf-local-games-browsers';

/** Whether games of `fort` open through Local WorkFort's own port. */
export const opensLocally = (fort: string): boolean => fort === LOCAL_FORT && isTauriDesktop();

// --- Can games open here? ----------------------------------------------------

const [games, setGames] = createSyncSignal<LocalGames | null>(null);

/** Reads again whether Local WorkFort can open games. */
export async function refreshLocalGames(): Promise<LocalGames> {
  const now = await localGames();
  setGames(now);
  return now;
}

/** `unknown` until Local WorkFort answered. Other forts decide when asked. */
export const canPlay = (fort: string): 'yes' | 'no' | 'unknown' => {
  if (!opensLocally(fort)) return 'yes';
  const g = games();
  return g ? (g.ready ? 'yes' : 'no') : 'unknown';
};

// --- Which browser -----------------------------------------------------------

/** Browsers that passed the check, and the one the player picked over the default. */
interface Remembered {
  passed: string[];
  chosen?: string;
}

function remembered(): Remembered {
  try {
    const r = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
    return {
      passed: Array.isArray(r.passed) ? r.passed.filter((id: unknown) => typeof id === 'string') : [],
      chosen: typeof r.chosen === 'string' ? r.chosen : undefined,
    };
  } catch {
    return { passed: [] };
  }
}

function remember(id: string, chosen: boolean): void {
  const r = remembered();
  const next: Remembered = { passed: [...new Set([...r.passed, id])], chosen: chosen ? id : r.chosen };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Restricted webviews: the check runs again next time.
  }
}

/** Browsers that failed since the app started: not offered again. */
const failed = new Set<string>();

/** A browser that can't open games, and the installed ones to try instead. */
export class BrowserUnfitError extends AppLaunchError {
  constructor(
    /** Undefined when the default browser isn't one Scope knows. */
    readonly browser: LocalBrowser | undefined,
    /** Why, as Pylon's codes. Empty when the check never finished. */
    readonly failures: string[],
    readonly others: LocalBrowser[],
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

/**
 * Pylon opens a game only at the address in the game's route. On other forts an
 * operator makes the routes; here the first Play does. A route stays as it is:
 * the browser keeps what a game stores under its address.
 */
async function ensureRoute(fort: string, build: AppBuild, port: number): Promise<void> {
  let pageToken = '';
  do {
    const query = new URLSearchParams({ project_id: build.projectId, limit: '100' });
    if (pageToken) query.set('page_token', pageToken);
    const answer = await askPylon(fort, `/routes?${query}`, {});
    let page;
    try {
      page = fromWireJson(ListRoutesResponseSchema, answer);
    } catch {
      throw new AppLaunchError('');
    }
    const found = page.routes.some((r) => {
      const to = r.upstream?.kind;
      return (
        r.projectId === build.projectId &&
        r.access?.mode === RouteAccessMode.TICKET &&
        to?.case === 'staticBundle' &&
        to.value.appId === build.appId
      );
    });
    if (found) return;
    pageToken = page.nextPageToken;
  } while (pageToken);

  const label = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const request = create(CreateRouteRequestSchema, {
    route: {
      projectId: build.projectId,
      listener: { protocol: RouteProtocol.HTTP, port, match: { host: `app-${label}.localhost` } },
      upstream: { kind: { case: 'staticBundle', value: { appId: build.appId, digest: build.digest } } },
      access: { mode: RouteAccessMode.TICKET },
    },
  });
  await askPylon(fort, '/routes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(toWireJson(CreateRouteRequestSchema, request)),
  }).catch((e) => {
    // Another window made it first.
    if (!(e instanceof AppLaunchError && e.code === 'listener_conflict')) throw e;
  });
}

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

/** Opens `url` in `browser`, or in the default one. Rust checks the address. */
export async function openGameUrl(url: string, browser: LocalBrowser | undefined): Promise<void> {
  await localOpenGame(url, browser?.id).catch(() => {
    throw new AppLaunchError('browser_failed');
  });
}

/** Opens the check page and waits for Pylon's verdict. */
async function check(fort: string, browser: LocalBrowser | undefined): Promise<BrowserCheck> {
  const request = toWireJson(CreateBrowserCheckRequestSchema, create(CreateBrowserCheckRequestSchema));
  const made = await askPylon(fort, '/browser-checks', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
  });
  let now = decoded(() => fromWireJson(CreateBrowserCheckResponseSchema, made).check);
  await openGameUrl(now.url, browser);
  for (let n = 0; n < MAX_POLLS && running(now); n++) {
    await new Promise((done) => setTimeout(done, POLL_MS));
    const read = await askPylon(fort, `/browser-checks/${encodeURIComponent(now.id)}`, {});
    now = decoded(() => fromWireJson(GetBrowserCheckResponseSchema, read).check);
  }
  return now;
}

/**
 * The game port and a browser that can open games on it: `picked`, else the one
 * picked before, else the default. A browser is checked before its first game.
 * Throws a {@link BrowserUnfitError} when it fails.
 */
export async function readyBrowser(
  fort: string,
  build: AppBuild,
  picked: string | undefined,
  onCheck: () => void,
): Promise<{ port: number; browser: LocalBrowser | undefined }> {
  const now = await refreshLocalGames().catch(() => {
    throw new AppLaunchError('');
  });
  if (!now.ready || now.port === null) throw new AppLaunchError('local_not_ready');
  const { port } = now;
  // Also before a check: without any route Pylon refuses to check.
  await ensureRoute(fort, build, now.listen_port);
  const find = (id: string | null | undefined) => now.browsers.find((b) => b.id === id);
  const { passed, chosen } = remembered();
  const browser = picked ? find(picked) : (find(chosen) ?? find(now.default_browser));
  if (picked && !browser) throw new AppLaunchError('browser_failed');
  if (browser && passed.includes(browser.id)) {
    if (picked) remember(browser.id, true);
    return { port, browser };
  }

  onCheck();
  const result = await check(fort, browser);
  if (result.state === BrowserCheckState.PASSED) {
    // An unknown default can change without Scope noticing: check it every time.
    if (browser) remember(browser.id, picked !== undefined);
    return { port, browser };
  }
  if (browser) failed.add(browser.id);
  // Safari can't keep a game's cookie on these addresses, so it is never offered.
  const others = now.browsers.filter((b) => !failed.has(b.id) && b.id !== 'safari');
  others.sort((a, b) => Number(passed.includes(b.id)) - Number(passed.includes(a.id)));
  throw new BrowserUnfitError(browser, result.failures, others);
}

/** For tests. */
export function resetLocalGames(): void {
  setGames(null);
  failed.clear();
}
