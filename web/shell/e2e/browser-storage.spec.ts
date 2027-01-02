// SPDX-License-Identifier: Apache-2.0
/**
 * Nothing stays in the browser (#workfort-product#881): the shell is used, reloaded and left,
 * and then the browser has no storage of it, whoever would have written it, libraries too.
 * `src/browser-storage.test.ts` checks the source.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';
import { savedJson, savedSettings, saveSettings } from './settings';

/** Reports every write, also one that is taken back. */
function watchWrites(): void {
  const w = window as any;
  const report = (what: string) => void w.__wrote(`${what} ${new Error().stack}`);
  for (const name of ['setItem', 'removeItem', 'clear'] as const) {
    const native = Storage.prototype[name] as (...args: unknown[]) => void;
    Storage.prototype[name] = function (this: Storage, ...args: unknown[]) {
      report(`${name}(${args[0] ?? ''})`);
      return native.apply(this, args);
    };
  }
  const open = IDBFactory.prototype.open;
  IDBFactory.prototype.open = function (...args) {
    report(`indexedDB.open(${args[0]})`);
    return open.apply(this, args);
  };
  const cookie = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
  Object.defineProperty(Document.prototype, 'cookie', {
    ...cookie,
    set(value: string) {
      report(`cookie ${value}`);
      cookie.set!.call(this, value);
    },
  });
}

const stored = (page: Page) =>
  page.evaluate(async () => ({
    local: Object.keys(localStorage),
    session: Object.keys(sessionStorage),
    databases: (await indexedDB.databases()).map((d) => d.name),
    caches: 'caches' in window ? await caches.keys() : [],
    cookie: document.cookie,
  }));
const NOTHING = { local: [], session: [], databases: [], caches: [], cookie: '' };

test('using the shell leaves nothing in the browser, and the settings are there after a reload', async ({ page }) => {
  const wrote: string[] = [];
  await page.exposeFunction('__wrote', (what: string) => void wrote.push(what));
  await page.addInitScript(watchWrites);
  const h = new ShellHarness(page, 'web');
  await h.install();
  await page.goto(`${CHAT_PATH}?channel=A`);
  await h.waitForShell();
  await h.waitForRemote('A');

  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.locator('void-dropdown-menu-item[value="settings"]').click();
  await page.locator('void-segmented-control[aria-label="Color scheme"]').getByText('Light').click();
  await page.locator('void-segmented-control[aria-label="Clock format"]').getByText('24-hour').click();
  await expect.poll(() => [savedSettings(page).get('wf-theme'), savedSettings(page).get('wf-clock')]).toEqual(['light', 'h23']);
  await expect.poll(() => savedJson(page, 'wf-last-location-v1').perFort).toEqual({ [FORT]: '/chat?channel=A' });
  expect(await stored(page)).toEqual(NOTHING);

  await page.goto('/');
  await h.waitForShell();
  await h.waitForRemote('A');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('html')).toHaveAttribute('data-hour-cycle', 'h23');
  await page.reload();
  await h.waitForShell();
  expect(await stored(page)).toEqual(NOTHING);
  expect(wrote).toEqual([]);
});

test('an update of a micro-UI reloads the page once, without storage', async ({ page }) => {
  const h = new ShellHarness(page, 'web');
  await h.install();
  await page.goto(`${CHAT_PATH}?channel=A`);
  await h.waitForShell();
  await h.waitForRemote('A');
  let loads = 0;
  page.on('load', () => void (loads += 1));
  const announce = () => page.evaluate(() =>
    void window.dispatchEvent(new CustomEvent('workfort:update-available', { detail: { service: 'chat', label: 'Chat', ui_hash: 'h2' } })));
  await announce();
  await page.clock.runFor(1000);
  await expect.poll(() => loads).toBe(1);
  await h.waitForShell();
  await h.waitForRemote('A');
  await announce();
  await expect(page.getByText('Update ready for Chat')).toBeVisible();
  await page.clock.runFor(10_000);
  expect(loads).toBe(1);
  expect(await stored(page)).toEqual(NOTHING);
});

test('a user who signs in with a password gets a page with their settings', async ({ page }) => {
  const h = new ShellHarness(page, 'web');
  await h.install();
  await saveSettings(page, { 'wf-theme': 'light' });
  let signedIn = false;
  await page.route('**/api/shell-preferences', (route) => (signedIn ? route.fallback() : route.fulfill({ status: 401 })));
  await page.route(`**/forts/${FORT}/api/session`, (route) => route.fulfill({ json: signedIn ? { authenticated: true, role: 'user' } : { authenticated: false } }));
  await page.route(`**/forts/${FORT}/api/sign-in`, (route) => route.fulfill({ json: { oidc: false, password: true } }));
  await page.route('**/v1/sign-in/email', (route) => {
    signedIn = true;
    return route.fulfill({ json: {} });
  });
  await page.goto(CHAT_PATH);
  await expect(page.locator('void-input[name="email"]')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.locator('void-input[name="email"] input').fill('a@example.com');
  await page.locator('void-input[name="password"] input').fill('synthetic');
  await page.locator('void-input[name="password"] input').press('Enter');
  await h.waitForShell();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  expect(await stored(page)).toEqual(NOTHING);
});
