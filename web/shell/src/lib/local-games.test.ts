// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from './saved-settings.fixture';
import { launchService } from './app-launch';
import { BrowserUnfitError } from './local-games';
import { enterNative, leaveNative } from './native.fixture';

vi.mock('./host', async (original) => (await import('./native.fixture')).hostWithNative(original));

const PORT = 16189;
const CHECK_URL = `http://pylon-check-3f9a.localhost:${PORT}/.well-known/workfort/browser-check/`;
const SERVICE_URL = `http://k7q2m9.localhost:${PORT}/.well-known/workfort/app-launch/#ticket`;
const CHROME = { id: 'chrome', name: 'Google Chrome' };
const FIREFOX = { id: 'firefox', name: 'Firefox' };

/** What happened, in order. */
let log: string[];
let games: Record<string, unknown>;
/** The verdict on the browser that opened the last check page. */
let verdict: (browser: string) => Record<string, unknown>;
let serviceUrl: string;
let created: () => Response;
let checked: string;

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const run = async () => {
  const done = launchService('local', 'rte_1', 'Admin').then(
    () => null,
    (e) => e,
  );
  await vi.runAllTimersAsync();
  return done;
};

beforeEach(() => {
  vi.useFakeTimers();
  savedSettings.clear();
  log = [];
  games = { ready: true, port: PORT, listen_port: 17000, browsers: [CHROME, FIREFOX], default_browser: 'chrome' };
  verdict = () => ({ state: 'BROWSER_CHECK_STATE_PASSED' });
  serviceUrl = SERVICE_URL;
  created = () => answer({ check: { id: 'chk_1', url: CHECK_URL, state: 'BROWSER_CHECK_STATE_PENDING' } }, 201);
  enterNative(async (cmd: string, args: any) => {
      if (cmd === 'local_games') return games;
      if (cmd !== 'local_open_game') throw new Error(`unexpected ${cmd}`);
      checked = args.browser ?? 'default';
      log.push(`open ${args.url === CHECK_URL ? 'check' : args.url === SERVICE_URL ? 'service' : args.url} in ${checked}`);
  });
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
        return answer({ launch_url: serviceUrl, app_domain: 'localhost' });
      }
      throw new Error(`unexpected ${url}`);
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  leaveNative();
});

describe('services on Local WorkFort', () => {
  it('checks the default browser before the first service only', async () => {
    expect(await run()).toBeNull();
    // The ticket comes after the check, so it can't run out meanwhile.
    expect(log).toEqual(['open check in chrome', 'ticket', 'open service in chrome']);
    log = [];
    expect(await run()).toBeNull();
    expect(log).toEqual(['ticket', 'open service in chrome']);
  });

  it('opens nothing in a browser that failed, and checks it again next time', async () => {
    verdict = () => ({ state: 'BROWSER_CHECK_STATE_FAILED', failures: ['cookie_dropped'] });
    const e = (await run()) as BrowserUnfitError;
    expect(e).toBeInstanceOf(BrowserUnfitError);
    expect([e.browser, e.failures]).toEqual([CHROME, ['cookie_dropped']]);
    expect(log).toEqual(['open check in chrome']);
    verdict = () => ({ state: 'BROWSER_CHECK_STATE_PASSED' });
    log = [];
    expect(await run()).toBeNull();
    expect(log).toEqual(['open check in chrome', 'ticket', 'open service in chrome']);
  });

  it('checks a default browser it does not know every time', async () => {
    games.default_browser = null;
    await run();
    await run();
    expect(log.filter((l) => l === 'open check in default')).toHaveLength(2);
    expect(log.at(-1)).toBe('open service in default');
  });

  it('keeps to a browser picked in an earlier version, until that one is gone', async () => {
    savedSettings.setItem('wf-local-games-browsers', JSON.stringify({ passed: ['firefox'], chosen: 'firefox' }));
    await run();
    expect(log).toEqual(['ticket', 'open service in firefox']);
    games.browsers = [CHROME];
    await run();
    expect(log.at(-1)).toBe('open service in chrome');
    games.browsers = [CHROME, FIREFOX];
    await run();
    expect(log.at(-1)).toBe('open service in firefox');
  });

  it('gives up on a check that never ends', async () => {
    verdict = () => ({ state: 'BROWSER_CHECK_STATE_RUNNING' });
    expect(await run()).toBeInstanceOf(BrowserUnfitError);
    expect(log).toEqual(['open check in chrome']);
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
    expect(log).toEqual([]);
  });

  it.each([
    'http://127.0.0.1:16189/#ticket',
    'http://k7q2m9.localhost:16180/#ticket',
    `http://localhost:${PORT}/#ticket`,
  ])('refuses a service at %s', async (url) => {
    serviceUrl = url;
    expect((await run()).code).toBe('unsafe_url');
    expect(log).toEqual(['open check in chrome', 'ticket']);
  });

  it('asks for an update when the versions cannot open services', async () => {
    games = { ready: false, port: null, browsers: [], default_browser: null };
    expect((await run()).code).toBe('local_not_ready');
    expect(log).toEqual([]);
  });
});
