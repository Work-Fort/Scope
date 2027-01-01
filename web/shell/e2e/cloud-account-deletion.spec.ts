// SPDX-License-Identifier: Apache-2.0
/**
 * "Delete WorkFort Cloud account" is only in Settings, which the menu also opens
 * without a session or a working fort, and always opens the same page in the system browser.
 * Only forts on WorkFort Cloud have it.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';

const URL = 'https://workfort.app/account/delete';

const CLOUD = { name: FORT, local: false, pylon: 'https://demo.wfort.cc' };

const link = (page: Page) => page.getByRole('link', { name: 'Delete WorkFort Cloud account' });

async function expectLink(page: Page): Promise<void> {
  await expect(link(page)).toBeVisible();
  await expect(link(page)).toHaveAttribute('href', URL);
  await expect(link(page)).toHaveAttribute('rel', 'noopener noreferrer');
}

/** Nothing on the page itself; Settings has it, from the menu. */
async function openInSettings(page: Page): Promise<void> {
  const menu = page.getByRole('button', { name: 'Menu', exact: true });
  await expect(menu).toBeInViewport({ ratio: 1 });
  await expect(page.locator('a[data-cloud-account-deletion]')).toHaveCount(0);
  await menu.click();
  await expect(page.getByRole('menuitem')).toHaveText(['Settings…', 'About…']);
  for (const item of await page.getByRole('menuitem').all()) await expect(item).toBeInViewport({ ratio: 1 });
  await page.getByRole('menuitem', { name: 'Settings…' }).click();
  await link(page).scrollIntoViewIfNeeded();
  await expectLink(page);
}

const fortDown = (page: Page) =>
  page.route((url) => url.pathname.startsWith(`/forts/${FORT}/api/`), (route) => route.abort());

test('browser: the sign-in page of a fort that is down has it in Settings, in a new tab', async ({ page, context }, info) => {
  const shell = new ShellHarness(page, 'web');
  shell.fort = CLOUD;
  await shell.install();
  await fortDown(page);
  const asked: string[] = [];
  await context.route('https://workfort.app/**', (route) => {
    asked.push(route.request().url());
    return route.fulfill({ contentType: 'text/html', body: '<title>Delete account</title>' });
  });
  await page.goto(`/forts/${FORT}/status`);
  await expect(page.locator('[data-action="retry-methods"]')).toBeVisible();
  await page.screenshot({ path: info.outputPath('sign-in.png') });
  await openInSettings(page);

  const [tab] = await Promise.all([context.waitForEvent('page'), link(page).click()]);
  await tab.waitForLoadState();
  expect(tab.url()).toBe(URL);
  expect(asked).toEqual([URL]);
  expect(await tab.evaluate(() => [window.opener, document.referrer])).toEqual([null, '']);
});

test('browser: the fort picker has it in Settings, and the keyboard gets back to the menu', async ({ page }, info) => {
  await new ShellHarness(page, 'web').install();
  await page.route((url) => url.pathname === '/api/forts', (route) =>
    route.fulfill({ json: [{ name: 'alpha', local: true }, { ...CLOUD, name: 'beta' }] }));
  await page.goto('/');
  await expect(page.locator('void-list-item')).toHaveCount(2);
  await page.screenshot({ path: info.outputPath('picker.png') });
  await openInSettings(page);
  await page.keyboard.press('Escape');
  await expect(link(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeFocused();
});

test('a self-hosted fort does not have it in Settings', async ({ page }, info) => {
  const shell = new ShellHarness(page, 'web');
  shell.fort = { name: FORT, local: false, pylon: 'https://fort.example.com', oidc_issuer: 'https://id.example.com' };
  await shell.install();
  await fortDown(page);
  await page.goto(`/forts/${FORT}/status`);
  await expect(page.locator('[data-action="retry-methods"]')).toBeVisible();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Settings…' }).click();
  await expect(page.getByText('Clock format')).toBeVisible();
  await expect(page.locator('[data-cloud-account-settings], a[data-cloud-account-deletion]')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('settings-self-hosted.png') });
});

test('desktop: Settings opens the page in the system browser', async ({ page }, info) => {
  const shell = new ShellHarness(page, 'desktop');
  shell.fort = CLOUD;
  await shell.install();
  await page.goto(CHAT_PATH);
  await shell.waitForShell();
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.locator('void-dropdown-menu-item[value="settings"]').click();
  await link(page).scrollIntoViewIfNeeded();
  await expectLink(page);
  await page.screenshot({ path: info.outputPath('settings.png') });
  await link(page).click();
  const opened = () => page.evaluate(() =>
    (window as any).__host.calls.filter((c: any) => /^open_/.test(c.cmd)).map((c: any) => [c.cmd, c.args]));
  await expect.poll(opened).toEqual([['open_external_url', { url: URL }]]);
});

test('Android: signed out with the fort down, opens the page in the system browser', async ({ browser }, info) => {
  const context = await browser.newContext({ viewport: { width: 393, height: 851 } });
  const page = await context.newPage();
  await page.addInitScript(() => {
    (window as any).__WORKFORT_HOST__ = {
      version: 1, transport: 'loopback', platform: 'android', token: 'page-token-of-the-test', hourCycle: 'h23',
      capabilities: ['get_oidc_session', 'check_oidc_session', 'open_external_url', 'start_oidc_login'],
    };
  });
  const shell = new ShellHarness(page, 'web');
  shell.fort = CLOUD;
  await shell.install();
  await fortDown(page);
  const opened: unknown[] = [];
  await page.route('**/_host/invoke', (route) => {
    const { command, args } = route.request().postDataJSON();
    if (command.startsWith('open_')) opened.push([command, args]);
    return route.fulfill({ json: null });
  });
  await page.goto(`/forts/${FORT}/status`);
  await expect(page.locator('void-input[name="fort_url"]')).toBeVisible();
  await page.screenshot({ path: info.outputPath('sign-in-phone.png') });
  await openInSettings(page);
  await link(page).click();
  await expect.poll(() => opened).toEqual([['open_external_url', { url: URL }]]);
  expect(context.pages()).toHaveLength(1);
  await context.close();
});
