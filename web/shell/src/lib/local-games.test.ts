// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { launchApp, launchService } from './app-launch';
import { BrowserUnfitError, canPlay, gamesError, refreshLocalGames, resetLocalGames } from './local-games';

const PORT = 16189;
const CHECK_URL = `http://pylon-check-3f9a.localhost:${PORT}/.well-known/workfort/browser-check/`;
const GAME_URL = `http://k7q2m9.localhost:${PORT}/.well-known/workfort/app-launch/#ticket`;
const BUILD = { projectId: 'prj_1', appId: 'app_1', digest: 'a'.repeat(64) };
const CHROME = { id: 'chrome', name: 'Google Chrome' };
const FIREFOX = { id: 'firefox', name: 'Firefox' };
const ROUTE = {
  id: 'rte_1',
  project_id: 'prj_1',
  listener: { protocol: 'ROUTE_PROTOCOL_HTTP', port: 17000, match: { host: 'app-1.localhost' } },
  revision: '3',
  upstream: { static_bundle: { app_id: 'app_1', digest: 'b'.repeat(64) } },
  access: { mode: 'ROUTE_ACCESS_MODE_TICKET' },
};
const SAFARI = { id: 'safari', name: 'Safari' };

/** What happened, in order. */
let log: string[];
let games: Record<string, unknown>;
/** The verdict on the browser that opened the last check page. */
let verdict: (browser: string) => Record<string, unknown>;
let gameUrl: string;
let created: () => Response;
let routes: (query: string) => Response;
let made: () => Response;
let changed: () => Response;
let checked: string;

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const play = (browser?: string, released = false) => launchApp('local', BUILD, 'Moose Dash', { browser, released, onCheck: () => log.push('checking') });
const run = async (browser?: string, released?: boolean) => {
  const done = play(browser, released).then(
    () => null,
    (e) => e,
  );
  await vi.runAllTimersAsync();
  return done;
};

// `mobile.ts` loads this on demand, which fake timers don't wait for.
beforeAll(async () => void (await import('@tauri-apps/api/core')));

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  resetLocalGames();
  log = [];
  games = { ready: true, port: PORT, listen_port: 17000, browsers: [CHROME, FIREFOX, SAFARI], default_browser: 'chrome' };
  verdict = () => ({ state: 'BROWSER_CHECK_STATE_PASSED' });
  gameUrl = GAME_URL;
  created = () => answer({ check: { id: 'chk_1', url: CHECK_URL, state: 'BROWSER_CHECK_STATE_PENDING' } }, 201);
  routes = () => answer({ routes: [ROUTE] });
  made = () => answer({ route: ROUTE }, 201);
  changed = () => answer({ route: ROUTE });
  window.__TAURI_INTERNALS__ = {
    invoke: vi.fn(async (cmd: string, args: any) => {
      if (cmd === 'local_games') return games;
      if (cmd !== 'local_open_game') throw new Error(`unexpected ${cmd}`);
      checked = args.browser ?? 'default';
      log.push(`open ${args.url === CHECK_URL ? 'check' : args.url === GAME_URL ? 'game' : args.url} in ${checked}`);
    }),
  } as unknown as typeof window.__TAURI_INTERNALS__;
  vi.stubGlobal('open', vi.fn(() => { throw new Error('never in the app window'); }));
  let reads = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === '/forts/local/api/browser-checks' && init.method === 'POST') return (reads = 0), created();
      if (url === '/forts/local/api/browser-checks/chk_1') {
        const state = ++reads < 2 ? { state: 'BROWSER_CHECK_STATE_RUNNING' } : verdict(checked);
        return answer({ check: { id: 'chk_1', url: CHECK_URL, ...state } });
      }
      if (url === '/forts/local/api/apps/launch') {
        log.push('ticket');
        return answer({ launch_url: gameUrl, app_domain: 'localhost' });
      }
      if (url === '/forts/local/api/routes') {
        log.push(`route ${String(init.body)}`);
        return made();
      }
      if (url === '/forts/local/api/routes/rte_1' && init.method === 'PATCH') {
        log.push(`change ${String(init.body)}`);
        return changed();
      }
      if (url.startsWith('/forts/local/api/routes?')) return routes(url.split('?')[1]);
      throw new Error(`unexpected ${url}`);
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete window.__TAURI_INTERNALS__;
});

describe('games on Local WorkFort', () => {
  it('checks the default browser before the first game only', async () => {
    expect(await run()).toBeNull();
    // The ticket comes after the check, so it can't run out meanwhile.
    expect(log).toEqual(['checking', 'open check in chrome', 'ticket', 'open game in chrome']);
    log = [];
    expect(await run()).toBeNull();
    expect(log).toEqual(['ticket', 'open game in chrome']);
  });

  it("opens a project's service the same way, and leaves its route alone", async () => {
    routes = () => { throw new Error('a service has its route already'); };
    const done = launchService('local', 'rte_9', 'Admin');
    await vi.runAllTimersAsync();
    await done;
    expect(log).toEqual(['open check in chrome', 'ticket', 'open game in chrome']);
  });

  it('opens no game in a browser that failed, and offers the others', async () => {
    games.default_browser = 'safari';
    verdict = (b) =>
      b === 'safari'
        ? { state: 'BROWSER_CHECK_STATE_FAILED', failures: ['cookie_dropped'] }
        : { state: 'BROWSER_CHECK_STATE_PASSED' };
    const e = (await run()) as BrowserUnfitError;
    expect(e).toBeInstanceOf(BrowserUnfitError);
    expect([e.browser, e.failures, e.others]).toEqual([SAFARI, ['cookie_dropped'], [CHROME, FIREFOX]]);
    expect(log).toEqual(['checking', 'open check in safari']);

    // The picked one is checked too, and used from then on.
    log = [];
    expect(await run('firefox')).toBeNull();
    expect(log).toEqual(['checking', 'open check in firefox', 'ticket', 'open game in firefox']);
    log = [];
    expect(await run()).toBeNull();
    expect(log).toEqual(['ticket', 'open game in firefox']);
  });

  it('offers nothing when every browser failed, and never Safari', async () => {
    verdict = () => ({ state: 'BROWSER_CHECK_STATE_EXPIRED', failures: ['not_reached'] });
    expect(((await run()) as BrowserUnfitError).others).toEqual([FIREFOX]);
    expect(((await run('firefox')) as BrowserUnfitError).others).toEqual([]);
    expect(log.some((l) => l === 'ticket')).toBe(false);
  });

  it('checks a default browser it does not know every time', async () => {
    games.default_browser = null;
    await run();
    await run();
    expect(log.filter((l) => l === 'open check in default')).toHaveLength(2);
    expect(log.at(-1)).toBe('open game in default');
  });

  it('gives a game its address before the check, once', async () => {
    // Not this game's: another access mode, another app.
    const others = [
      { ...ROUTE, access: { mode: 'ROUTE_ACCESS_MODE_AUTHENTICATED' } },
      { ...ROUTE, upstream: { static_bundle: { app_id: 'app_2', digest: 'b'.repeat(64) } } },
    ];
    routes = () => answer({ routes: others });
    expect(await run()).toBeNull();
    expect(log.slice(1)).toEqual(['checking', 'open check in chrome', 'ticket', 'open game in chrome']);
    expect(JSON.parse(log[0].slice('route '.length))).toEqual({
      route: {
        project_id: 'prj_1',
        listener: {
          protocol: 'ROUTE_PROTOCOL_HTTP',
          port: 17000,
          match: { host: expect.stringMatching(/^app-[0-9a-f]{32}\.localhost$/) },
        },
        upstream: { static_bundle: { app_id: 'app_1', digest: BUILD.digest } },
        access: { mode: 'ROUTE_ACCESS_MODE_TICKET' },
      },
    });

    // On a later page of the list.
    routes = (q) => (q.includes('page_token=p2') ? answer({ routes: [ROUTE] }) : answer({ routes: others, next_page_token: 'p2' }));
    log = [];
    expect(await run()).toBeNull();
    expect(log).toEqual(['ticket', 'open game in chrome']);
  });

  it('goes on when another window made the address, and stops at any other refusal', async () => {
    let lists = 0;
    routes = () => answer(lists++ ? { routes: [ROUTE] } : {});
    made = () => answer({ code: 'listener_conflict' }, 409);
    expect(await run()).toBeNull();
    expect(lists).toBe(2);
    // Something else has the address.
    routes = () => answer({});
    expect((await run()).code).toBe('listener_conflict');
    made = () => answer({ code: 'not_allowed' }, 403);
    log = [];
    expect((await run()).code).toBe('not_allowed');
    expect(log).toHaveLength(1);
  });

  it('gives a game the same address every time, and each game its own', async () => {
    routes = () => answer({});
    const hosts = [];
    for (const build of [BUILD, { ...BUILD, digest: 'c'.repeat(64) }, { ...BUILD, appId: 'app_2' }]) {
      log = [];
      const done = launchApp('local', build, 'Moose Dash');
      await vi.runAllTimersAsync();
      await done;
      hosts.push(JSON.parse(log[0].slice('route '.length)).route.listener.match.host);
    }
    expect(hosts[1]).toBe(hosts[0]);
    expect(hosts[2]).not.toBe(hosts[0]);
  });

  it('moves the address to a new release, but not to a test build', async () => {
    await run();
    expect(log.filter((l) => l.startsWith('change'))).toEqual([]);
    log = [];
    expect(await run(undefined, true)).toBeNull();
    const sent = JSON.parse(log[0].slice('change '.length));
    expect(sent.base_revision).toBe('3');
    expect(sent.route.upstream.static_bundle).toEqual({ app_id: 'app_1', digest: BUILD.digest });
    expect(sent.route.listener.match.host).toBe('app-1.localhost');
    expect(log.slice(1)).toEqual(['ticket', 'open game in chrome']);

    // Already there.
    routes = () => answer({ routes: [{ ...ROUTE, upstream: { static_bundle: { app_id: 'app_1', digest: BUILD.digest } } }] });
    log = [];
    await run(undefined, true);
    expect(log).toEqual(['ticket', 'open game in chrome']);
  });

  it('looks again once when another window changed the address first', async () => {
    let refusals = 1;
    changed = () => (refusals-- > 0 ? answer({ code: 'stale_revision' }, 409) : answer({ route: ROUTE }));
    expect(await run(undefined, true)).toBeNull();
    expect(log.filter((l) => l.startsWith('change'))).toHaveLength(2);
    refusals = 2;
    log = [];
    expect((await run(undefined, true)).code).toBe('stale_revision');
    expect(log).toHaveLength(2);
  });

  it('keeps the reason when Local WorkFort cannot answer', async () => {
    const tauri = window.__TAURI_INTERNALS__ as unknown as { invoke: unknown };
    const { invoke } = tauri;
    tauri.invoke = async () => { throw 'config.json is damaged'; };
    await expect(refreshLocalGames()).rejects.toBe('config.json is damaged');
    expect([canPlay('local'), gamesError()]).toEqual(['unknown', 'config.json is damaged']);
    tauri.invoke = invoke;
    await refreshLocalGames();
    expect([canPlay('local'), gamesError()]).toEqual(['yes', '']);
  });

  it('goes back to the default browser when the picked one is gone', async () => {
    await run('firefox');
    games.browsers = [CHROME];
    log = [];
    await run();
    expect(log.at(-1)).toBe('open game in chrome');
  });

  it('gives up on a check that never ends', async () => {
    verdict = () => ({ state: 'BROWSER_CHECK_STATE_RUNNING' });
    expect(await run()).toBeInstanceOf(BrowserUnfitError);
    expect(log).toEqual(['checking', 'open check in chrome']);
  });

  it.each([
    ['no_apps', () => answer({ code: 'no_apps' }, 409)],
    ['rate_limited', () => answer({ code: 'rate_limited' }, 429)],
    ['signed_out', () => answer({ error: 'authentication required' }, 401)],
    ['unreachable', () => new Response('pylon unreachable', { status: 502 })],
    ['', () => answer({ check: null }, 201)],
  ] as [string, () => Response][])('reports %j when the check cannot start', async (code, response) => {
    created = response;
    expect((await run()).code).toBe(code);
    expect(log).toEqual(['checking']);
  });

  it.each([
    'http://127.0.0.1:16189/#ticket',
    'http://k7q2m9.localhost:16180/#ticket',
    `http://localhost:${PORT}/#ticket`,
  ])('refuses a game at %s', async (url) => {
    gameUrl = url;
    expect((await run()).code).toBe('unsafe_url');
    expect(log).toEqual(['checking', 'open check in chrome', 'ticket']);
  });

  it('asks for an update when the versions cannot open games', async () => {
    games = { ready: false, port: null, browsers: [], default_browser: null };
    expect(canPlay('local')).toBe('unknown');
    await refreshLocalGames();
    expect(canPlay('local')).toBe('no');
    expect(canPlay('home')).toBe('yes');
    expect((await run()).code).toBe('local_not_ready');
    expect(log).toEqual([]);
  });
});
