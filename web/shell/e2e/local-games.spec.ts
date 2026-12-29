// SPDX-License-Identifier: Apache-2.0
/**
 * Opening a project's service on Local WorkFort, in the desktop shell with the
 * app's commands and Pylon mocked: the browser check before the first one, and
 * what the user reads when the browser fails.
 */
import { expect, test, type Page } from '@playwright/test';
import { installHostMock } from './harness';

const API = '/forts/local/api';
const PORT = 16189;
const CHECK_URL = `http://pylon-check-3f9a.localhost:${PORT}/.well-known/workfort/browser-check/`;
const SERVICE_URL = `http://k7q2m9.localhost:${PORT}/.well-known/workfort/app-launch/#ticket`;
const SERVICES = [
  { name: 'combine', label: 'Combine', route: '/combine', connected: true, ui: false, display: 'nav' },
  { name: 'rt_1', label: 'Admin', route: '/rt_1', connected: true, ui: true, display: 'nav', project_id: 'prj_1', route_id: 'rte_1' },
];

/** Answers `local_games` and records what opens where. */
function mockBrowsers(port: number): void {
  const w = window as any;
  w.__opened = [] as string[][];
  Object.assign(w.__host.commands, {
    local_games: () => ({ ready: true, port, listen_port: 17000, browsers: [{ id: 'safari', name: 'Safari' }], default_browser: 'safari' }),
    local_open_game: ({ url, browser }: any) => void w.__opened.push([url, browser]),
  });
}

const opened = (page: Page) => page.evaluate(() => (window as any).__opened as string[][]);

/** Clicks the service in the 9-dot menu; Pylon answers the browser check with `verdict`. */
async function openService(page: Page, verdict: object) {
  await page.addInitScript(installHostMock);
  await page.addInitScript(mockBrowsers, PORT);
  await page.routeWebSocket(/\/ws\/shell$/, () => {});
  await page.route((u) => u.pathname === '/api/forts', (r) => r.fulfill({ json: [{ name: 'local', local: false }] }));
  await page.route((u) => u.pathname === '/api/notifications', (r) => r.fulfill({ json: { notifications: [], unread: 0 } }));
  await page.route((u) => u.pathname.startsWith(`${API}/`), (route) => {
    const check = { id: 'chk_1', url: CHECK_URL, state: 'BROWSER_CHECK_STATE_PENDING' };
    switch (new URL(route.request().url()).pathname.slice(API.length)) {
      case '/services':
        return route.fulfill({ json: { fort: 'local', services: SERVICES, conflicts: [] } });
      case '/session':
        return route.fulfill({ json: { authenticated: true, role: 'user' } });
      case '/theme':
        return route.fulfill({ status: 204 });
      case '/browser-checks':
        return route.fulfill({ status: 201, json: { check } });
      case '/browser-checks/chk_1':
        return route.fulfill({ json: { check: { ...check, ...verdict } } });
      case '/apps/launch':
        return route.fulfill({ json: { launch_url: SERVICE_URL, app_domain: 'localhost' } });
      default:
        return route.fulfill({ status: 404, body: 'not stubbed' });
    }
  });
  await page.goto('/forts/local/status');
  await page.locator('.app-launcher__trigger').click();
  await page.locator('.app-launcher__row[data-service="rt_1"]').click();
}

test('a service opens once its browser passed the check', async ({ page }) => {
  await openService(page, { state: 'BROWSER_CHECK_STATE_PASSED' });
  await expect.poll(() => opened(page)).toEqual([[CHECK_URL, 'safari'], [SERVICE_URL, 'safari']]);
  // Never in the app's own window.
  expect(new URL(page.url()).pathname).toBe('/forts/local/status');
});

test('a browser that fails the check opens nothing, and the user reads why', async ({ page }) => {
  await openService(page, { state: 'BROWSER_CHECK_STATE_FAILED', failures: ['cookie_dropped'] });
  await expect(page.locator('void-toast')).toContainText("Safari can't safely open services");
  expect(await opened(page)).toEqual([[CHECK_URL, 'safari']]);
});
