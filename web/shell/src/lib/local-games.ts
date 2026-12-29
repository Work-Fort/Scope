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
  UpdateRouteRequestSchema,
  type BrowserCheck,
  type Route,
} from '@workfort/proto';
import { create, type JsonValue } from '@bufbuild/protobuf';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import type { AppBuild } from './app-launch';
import { AppLaunchError } from './app-launch-error';
import { LOCAL_FORT } from './local-onboarding';
import { isDesktopApp, localGames, localOpenGame, type LocalBrowser, type LocalGames } from './mobile';
import { createSyncSignal } from './sync-signal';
import { stripNulls } from './wire';
import { shellStorage } from './shell-storage';

const REQUEST_TIMEOUT_MS = 15_000;
const POLL_MS = 1000;
/** Pylon ends a check after 60 seconds. */
const MAX_POLLS = 70;
const STORAGE_KEY = 'wf-local-games-browsers';

/** Whether games of `fort` open through Local WorkFort's own port. */
export const opensLocally = (fort: string): boolean => fort === LOCAL_FORT && isDesktopApp();

// --- Can games open here? ----------------------------------------------------

const [games, setGames] = createSyncSignal<LocalGames | null>(null);

const [gamesError, setGamesError] = createSyncSignal('');

/** Why Local WorkFort couldn't say whether it opens games, if it couldn't. */
export { gamesError };

/** Reads again whether Local WorkFort can open games. */
export async function refreshLocalGames(): Promise<LocalGames> {
  try {
    const now = await localGames();
    setGames(now);
    setGamesError('');
    return now;
  } catch (e) {
    // The host rejects with the command's error string.
    setGamesError((e instanceof Error ? e.message : String(e)) || 'Unknown error');
    throw e;
  }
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
    const r = JSON.parse(shellStorage.getItem(STORAGE_KEY) ?? '{}');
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
    shellStorage.setItem(STORAGE_KEY, JSON.stringify(next));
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

/** The route that opens `build`'s game, if there is one. Pylon allows only one. */
async function findRoute(fort: string, build: AppBuild): Promise<Route | undefined> {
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
    const found = page.routes.find((r) => {
      const to = r.upstream?.kind;
      return (
        r.projectId === build.projectId &&
        r.access?.mode === RouteAccessMode.TICKET &&
        to?.case === 'staticBundle' &&
        to.value.appId === build.appId
      );
    });
    if (found) return found;
    pageToken = page.nextPageToken;
  } while (pageToken);
  return undefined;
}

/**
 * A game's host. The same for every build and every time, because the browser
 * keeps what a game stores under its address.
 */
function gameHost(build: AppBuild): string {
  const name = new TextEncoder().encode(JSON.stringify([build.projectId, build.appId]));
  return `app-${bytesToHex(sha256(name).slice(0, 16))}.localhost`;
}

const sendJson = (method: string, body: JsonValue): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const hasCode = (e: unknown, code: string) => e instanceof AppLaunchError && e.code === code;

/**
 * Pylon opens a game only at the address in the game's route. On other forts an
 * operator makes the routes; here the first Play does.
 *
 * The route also names the released build. Pylon opens any other build only for
 * members of the game's team, so playing a newer release (`released`) moves the
 * route to it. Test builds leave the route alone. The address never changes.
 */
async function ensureRoute(fort: string, build: AppBuild, port: number, released: boolean): Promise<void> {
  let route = await findRoute(fort, build);
  if (!route) {
    const request = create(CreateRouteRequestSchema, {
      route: {
        projectId: build.projectId,
        listener: { protocol: RouteProtocol.HTTP, port, match: { host: gameHost(build) } },
        upstream: { kind: { case: 'staticBundle', value: { appId: build.appId, digest: build.digest } } },
        access: { mode: RouteAccessMode.TICKET },
      },
    });
    try {
      await askPylon(fort, '/routes', sendJson('POST', toWireJson(CreateRouteRequestSchema, request)));
      return;
    } catch (e) {
      if (!hasCode(e, 'listener_conflict')) throw e;
      // Another window made it first. Anything else at that address is an error.
      route = await findRoute(fort, build);
      if (!route) throw e;
    }
  }
  if (!released) return;
  for (let last = false; ; last = true) {
    const to = route?.upstream?.kind;
    if (!route || to?.case !== 'staticBundle' || to.value.digest === build.digest) return;
    to.value.digest = build.digest;
    const request = create(UpdateRouteRequestSchema, { id: route.id, route, baseRevision: route.revision });
    try {
      const path = `/routes/${encodeURIComponent(route.id)}`;
      await askPylon(fort, path, sendJson('PATCH', toWireJson(UpdateRouteRequestSchema, request)));
      return;
    } catch (e) {
      // Another window changed it first: look again, once.
      if (last || !hasCode(e, 'stale_revision')) throw e;
      route = await findRoute(fort, build);
    }
  }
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

/** How a game is started on Local WorkFort. */
export interface LocalPlay {
  /** The browser the player picked, if any. */
  browser?: string;
  /** The build is the game's current release, not a test build. */
  released?: boolean;
  /** Hears when a check of the browser starts. */
  onCheck?: () => void;
}

/** Where Local WorkFort's games open, and in which browser. */
export interface LocalBrowserReady {
  port: number;
  /** Undefined for a default browser Scope doesn't know. */
  browser: LocalBrowser | undefined;
}

/**
 * The game port and a browser that can open games on it: the picked one, else the one
 * picked before, else the default. A browser is checked before its first game.
 * Throws a {@link BrowserUnfitError} when it fails. `build` is null for a
 * project's service, which has its route already.
 */
export async function readyBrowser(
  fort: string,
  build: AppBuild | null,
  { browser: picked, released = false, onCheck }: LocalPlay,
): Promise<LocalBrowserReady> {
  const now = await refreshLocalGames().catch(() => {
    throw new AppLaunchError('');
  });
  if (!now.ready || now.port === null) throw new AppLaunchError('local_not_ready');
  const { port } = now;
  // Also before a check: without any route Pylon refuses to check.
  if (build) await ensureRoute(fort, build, now.listen_port, released);
  const find = (id: string | null | undefined) => now.browsers.find((b) => b.id === id);
  const { passed, chosen } = remembered();
  const browser = picked ? find(picked) : (find(chosen) ?? find(now.default_browser));
  if (picked && !browser) throw new AppLaunchError('browser_failed');
  if (browser && passed.includes(browser.id)) {
    if (picked) remember(browser.id, true);
    return { port, browser };
  }

  onCheck?.();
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
  setGamesError('');
  failed.clear();
}
