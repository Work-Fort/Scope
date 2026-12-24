// SPDX-License-Identifier: Apache-2.0
/**
 * Desktop fort sign-in after a browser attempt that never came back: the user
 * can sign in again, cancel, or reopen the page without restarting the app.
 */
import { expect, test, type Page } from '@playwright/test';
import { FORT, ShellHarness } from './harness';

/** `hang`: the lookup never answers. `noBrowser`: the browser does not start. */
type Backend = { hang?: boolean; noBrowser?: boolean };

const setBackend = (page: Page, backend: Backend) =>
  page.evaluate((b) => { (window as any).__signIn = b; }, backend);

const opened = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    (window as any).__tauriCalls
      .filter((c: any) => c.cmd === 'open_external_url')
      .map((c: any) => c.args.url),
  );

test.beforeEach(async ({ page }) => {
  await new ShellHarness(page, 'tauri').install();
  await page.addInitScript(() => {
    const w = window as any;
    const invoke = w.__TAURI_INTERNALS__.invoke;
    let logins = 0;
    w.__signIn = {};
    w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
      const answer = await invoke(cmd, args);
      switch (cmd) {
        case 'check_oidc_session':
          return { authenticated: false };
        case 'start_fort_login':
          if (w.__signIn.hang) return new Promise(() => {});
          logins += 1;
          return { status: 'ready', auth_url: `https://id.example.com/authorize?n=${logins}`, state: 's' };
        case 'open_external_url':
          if (w.__signIn.noBrowser) throw 'no browser';
          return null;
        default:
          return answer;
      }
    };
  });
  await page.goto(`/forts/${FORT}/status`);
  await page.locator('void-input[name="fort_url"] input').fill('fort.example.com');
});

const signIn = (page: Page) => page.locator('void-button[type="submit"]').first();
const action = (page: Page, name: string) => page.locator(`[data-action="${name}"]`);

test('a second sign-in opens the browser again', async ({ page }, info) => {
  await signIn(page).click();
  await expect.poll(() => opened(page)).toHaveLength(1);
  await expect(action(page, 'reopen-browser')).toBeVisible();
  await expect(signIn(page)).toHaveText('Sign In');
  await page.screenshot({ path: info.outputPath('waiting.png') });

  await signIn(page).click();
  await expect.poll(() => opened(page)).toEqual([
    'https://id.example.com/authorize?n=1',
    'https://id.example.com/authorize?n=2',
  ]);
  await expect(signIn(page)).toHaveText('Sign In');
});

test('a hung lookup can be cancelled and tried again', async ({ page }, info) => {
  await setBackend(page, { hang: true });
  await signIn(page).click();
  await expect(signIn(page)).toHaveText('Connecting...');
  await page.screenshot({ path: info.outputPath('connecting.png') });
  await action(page, 'cancel-sign-in').click();
  await expect(signIn(page)).toHaveText('Sign In');
  await expect
    .poll(() => page.evaluate(() => (window as any).__tauriInvokes))
    .toContain('cancel_oidc_loopback');

  await setBackend(page, {});
  await signIn(page).click();
  await expect.poll(() => opened(page)).toHaveLength(1);
});

test('a browser that does not start is reported and can be opened again', async ({ page }, info) => {
  await setBackend(page, { noBrowser: true });
  await signIn(page).click();
  await expect(page.getByText('Could not open your browser (no browser)')).toBeVisible();
  await expect(signIn(page)).toHaveText('Sign In');
  await page.screenshot({ path: info.outputPath('no-browser.png') });

  await setBackend(page, {});
  await action(page, 'reopen-browser').click();
  await expect(page.getByText('Could not open your browser')).toHaveCount(0);
  await expect.poll(() => opened(page)).toHaveLength(2);
  const urls = await opened(page);
  expect(urls[1]).toBe(urls[0]);

  await action(page, 'cancel-sign-in').click();
  await expect(action(page, 'reopen-browser')).toHaveCount(0);
});
