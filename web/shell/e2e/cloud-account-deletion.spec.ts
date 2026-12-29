// SPDX-License-Identifier: Apache-2.0
/**
 * "Delete WorkFort Cloud account" is there without a session or a working fort,
 * and in Settings, and always opens the same page in the system browser.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';

const URL = 'https://workfort.app/account/delete';

const link = (page: Page) => page.getByRole('link', { name: 'Delete WorkFort Cloud account' });

async function expectLink(page: Page): Promise<void> {
  await expect(link(page)).toBeVisible();
  await expect(link(page)).toHaveAttribute('href', URL);
  await expect(link(page)).toHaveAttribute('rel', 'noopener noreferrer');
}

const fortDown = (page: Page) =>
  page.route((url) => url.pathname.startsWith(`/forts/${FORT}/api/`), (route) => route.abort());

test('browser: a fort that is down still offers the page, in a new tab', async ({ page, context }, info) => {
  await new ShellHarness(page, 'web').install();
  await fortDown(page);
  const asked: string[] = [];
  await context.route('https://workfort.app/**', (route) => {
    asked.push(route.request().url());
    return route.fulfill({ contentType: 'text/html', body: '<title>Delete account</title>' });
  });
  await page.goto(`/forts/${FORT}/status`);
  await expect(page.locator('[data-action="retry-methods"]')).toBeVisible();
  await expectLink(page);
  await page.screenshot({ path: info.outputPath('sign-in.png') });

  const [tab] = await Promise.all([context.waitForEvent('page'), link(page).click()]);
  await tab.waitForLoadState();
  expect(tab.url()).toBe(URL);
  expect(asked).toEqual([URL]);
  expect(await tab.evaluate(() => [window.opener, document.referrer])).toEqual([null, '']);
});

test('browser: the fort picker offers the page', async ({ page }, info) => {
  await new ShellHarness(page, 'web').install();
  await page.route((url) => url.pathname === '/api/forts', (route) =>
    route.fulfill({ json: [{ name: 'alpha', local: true }, { name: 'beta', local: true }] }));
  await page.goto('/');
  await expect(page.locator('void-list-item')).toHaveCount(2);
  await expectLink(page);
  await page.screenshot({ path: info.outputPath('picker.png') });
});

test('desktop: Settings opens the page in the system browser', async ({ page }, info) => {
  const shell = new ShellHarness(page, 'desktop');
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
  await new ShellHarness(page, 'web').install();
  await fortDown(page);
  const opened: unknown[] = [];
  await page.route('**/_host/invoke', (route) => {
    const { command, args } = route.request().postDataJSON();
    if (command.startsWith('open_')) opened.push([command, args]);
    return route.fulfill({ json: null });
  });
  await page.goto(`/forts/${FORT}/status`);
  await expect(page.locator('void-input[name="fort_url"]')).toBeVisible();
  await expectLink(page);
  await page.screenshot({ path: info.outputPath('sign-in-phone.png') });
  await link(page).click();
  await expect.poll(() => opened).toEqual([['open_external_url', { url: URL }]]);
  expect(context.pages()).toHaveLength(1);
  await context.close();
});
