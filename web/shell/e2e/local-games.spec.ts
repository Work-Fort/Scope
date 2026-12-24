// SPDX-License-Identifier: Apache-2.0
/**
 * Playing Arcade games on Local WorkFort, in the desktop shell with the Tauri
 * IPC and Pylon mocked: the browser check before the first game, what the
 * player reads when a browser fails, and versions that can't open games. Set
 * `ARCADE_SHOTS=<dir>` to save review screenshots.
 */
import { expect, test, type Page } from '@playwright/test';
import { answerPromoted } from '../src/lib/arcade.fixture';
import { installTauriMock } from './harness';

const SHOTS = process.env.ARCADE_SHOTS;
const API = '/forts/local/api';
const PORT = 16189;
const CHECK_URL = `http://pylon-check-3f9a.localhost:${PORT}/.well-known/workfort/browser-check/`;
const GAME_URL = `http://k7q2m9.localhost:${PORT}/.well-known/workfort/app-launch/#ticket`;
const BROWSERS = [
  { id: 'chrome', name: 'Google Chrome' },
  { id: 'firefox', name: 'Firefox' },
  { id: 'safari', name: 'Safari' },
];

interface Games {
  ready: boolean;
  browsers: typeof BROWSERS;
  default_browser: string | null;
}

/** Answers `local_games` and records what opens where. */
function mockGames(games: unknown): void {
  const w = window as any;
  const invoke = w.__TAURI_INTERNALS__.invoke;
  w.__opened = [] as string[][];
  w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
    if (cmd === 'local_games') {
      if (typeof games === 'string') throw games;
      return games;
    }
    if (cmd === 'local_open_game') return void w.__opened.push([args.url, args.browser]);
    // Rust sends everything but reads: XHR passes the fetch shim by.
    if (cmd === 'proxy_http') {
      return new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        xhr.open(args.method, args.path);
        xhr.onload = () => resolve({ status: xhr.status, content_type: 'application/json', body: xhr.responseText });
        xhr.send(args.body);
      });
    }
    return invoke(cmd, args);
  };
}

const opened = (page: Page) => page.evaluate(() => (window as any).__opened as string[][]);

/** `verdict` answers each read of a check, for the browser its page opened in. */
async function openArcade(page: Page, theme: string, games: Games | string, verdict: (browser: string) => object) {
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), theme);
  await page.addInitScript(installTauriMock);
  const answer = typeof games === 'string' ? games : { ...games, port: games.ready ? PORT : null, listen_port: 17000 };
  await page.addInitScript(mockGames, answer);
  await page.routeWebSocket(/\/ws\/shell$/, () => {});
  await page.route((u) => u.pathname === '/api/forts', (r) => r.fulfill({ json: [{ name: 'local', local: false }] }));
  await page.route((u) => u.pathname === '/api/notifications', (r) => r.fulfill({ json: { notifications: [], unread: 0 } }));
  await page.route(
    (u) => u.pathname.startsWith(`${API}/`),
    async (route) => {
      const path = new URL(route.request().url()).pathname.slice(API.length);
      const check = { id: 'chk_1', url: CHECK_URL, state: 'BROWSER_CHECK_STATE_PENDING' };
      switch (path) {
        case '/services': {
          const capabilities = ['workfort.combine.v1.web-bundle'];
          const combine = { name: 'combine', label: 'Combine', route: '/combine', connected: true, ui: true, display: 'nav', capabilities };
          return route.fulfill({ json: { fort: 'local', services: [combine], conflicts: [] } });
        }
        case '/session':
          return route.fulfill({ json: { authenticated: true, role: 'user' } });
        case '/theme':
          return route.fulfill({ status: 204 });
        case '/routes':
          return route.fulfill({ json: route.request().method() === 'GET' ? {} : { route: {} } });
        case '/browser-checks':
          return route.fulfill({ status: 201, json: { check } });
        case '/browser-checks/chk_1':
          return route.fulfill({ json: { check: { ...check, ...verdict((await opened(page)).at(-1)![1]) } } });
        case '/apps/launch':
          return route.fulfill({ json: { launch_url: GAME_URL, app_domain: 'localhost' } });
        case '/combine/api/v1/bundles/promoted': {
          const a = answerPromoted(route.request().postDataJSON());
          return route.fulfill({ status: a.status, json: a.body });
        }
        default:
          return route.fulfill({ status: 404, body: 'not stubbed' });
      }
    },
  );
  await page.goto('/forts/local/arcade');
  await expect(page.locator('[data-game]')).toHaveCount(24);
}

const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

const FAILED = { state: 'BROWSER_CHECK_STATE_FAILED', failures: ['cookie_dropped'] };
const PASSED = { state: 'BROWSER_CHECK_STATE_PASSED' };

for (const theme of ['dark', 'light']) {
  test(`${theme}: a browser that fails, then one that passes`, async ({ page }) => {
    let finish = false;
    await openArcade(page, theme, { ready: true, browsers: BROWSERS, default_browser: 'safari' }, (b) =>
      !finish ? { state: 'BROWSER_CHECK_STATE_RUNNING' } : b === 'safari' ? FAILED : PASSED,
    );
    const card = page.locator('[data-game]').first();
    await card.locator('[data-action="play"]').click();
    await expect(card.locator('[data-play-checking]')).toContainText('Checking your browser');
    await shot(page, `local-games-${theme}-checking`);

    finish = true;
    const error = card.locator('[data-play-error]');
    await expect(error).toContainText("Safari can't open games");
    await expect(error.locator('[data-browser]')).toHaveText(['Try Google Chrome', 'Try Firefox']);
    // Everything fits in the card.
    expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await shot(page, `local-games-${theme}-failed`);

    await error.locator('[data-browser="firefox"]').click();
    await expect.poll(() => opened(page)).toEqual([
      [CHECK_URL, 'safari'],
      [CHECK_URL, 'firefox'],
      [GAME_URL, 'firefox'],
    ]);
    await expect(error).toHaveCount(0);
    await expect(card.locator('[data-play-checking]')).toHaveCount(0);
    await shot(page, `local-games-${theme}-passed`);
    // Never in the app's own window.
    expect(new URL(page.url()).pathname).toBe('/forts/local/arcade');
  });

  test(`${theme}: no browser can open games`, async ({ page }) => {
    const only = { ready: true, browsers: [BROWSERS[2]], default_browser: 'safari' };
    await openArcade(page, theme, only, () => FAILED);
    const card = page.locator('[data-game]').first();
    await card.locator('[data-action="play"]').click();
    await expect(card.locator('[data-play-error]')).toContainText('Install Chrome, Edge or Firefox');
    await expect(card.locator('[data-browser]')).toHaveCount(0);
    await shot(page, `local-games-${theme}-no-browser`);
    expect(await opened(page)).toEqual([[CHECK_URL, 'safari']]);
  });

  test(`${theme}: versions that can't open games have no Play`, async ({ page }) => {
    await openArcade(page, theme, { ready: false, browsers: [], default_browser: null }, () => FAILED);
    await expect(page.locator('[data-play-update]')).toContainText('Update Local WorkFort to play');
    await expect(page.locator('[data-action="play"]')).toHaveCount(0);
    await shot(page, `local-games-${theme}-update`);
  });

  test(`${theme}: Local WorkFort can't say whether games open`, async ({ page }) => {
    await openArcade(page, theme, 'The Local WorkFort settings could not be read', () => FAILED);
    await expect(page.locator('[data-play-unknown]')).toContainText('settings could not be read');
    await expect(page.locator('[data-action="play"]')).toHaveCount(0);
    await shot(page, `local-games-${theme}-unknown`);
  });
}
