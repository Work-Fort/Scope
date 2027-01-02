// SPDX-License-Identifier: Apache-2.0
/** What the app asks before messages that wait to be sent are deleted. */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';

const SIZES = [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]] as const;

const calls = (page: Page, cmd: string) =>
  page.evaluate((c) => (window as any).__host.calls.filter((x: any) => x.cmd === c).map((x: any) => x.args), cmd);
const dialog = (page: Page) => page.locator('[data-dialog="unsent"]');
const press = (page: Page, name: string) => dialog(page).getByRole('button', { name, exact: true }).click();

/** An app that keeps `waiting` messages until they are discarded. */
async function start(page: Page, waiting: number, signedIn = true): Promise<ShellHarness> {
  await page.addInitScript(() => localStorage.setItem('wf-theme', 'dark'));
  const shell = new ShellHarness(page, 'desktop');
  shell.fort = { name: FORT, label: 'Home Fort', local: true, pylon: 'https://home.example', signed_in: true };
  await shell.install();
  await page.addInitScript(([waiting, signedIn]) => {
    const w = window as any;
    w.__WORKFORT_HOST__.capabilities.push('switch_fort', 'add_fort', 'rename_fort', 'remove_fort', 'check_fort',
      'outbox_open', 'outbox_put', 'outbox_remove', 'outbox_waiting', 'finish_sign_in', 'cancel_sign_in');
    const wipe = (answer: unknown) => ({ discard = 0 }: any) => (discard < waiting ? { waiting } : answer);
    Object.assign(w.__host.commands, {
      check_oidc_session: () => ({ authenticated: signedIn, identity: { role: 'user' } }),
      check_fort: () => ({ reachable: true }),
      outbox_open: () => ({ status: 'ok', epoch: 1 }),
      outbox_waiting: () => ({ waiting }),
      oidc_logout: wipe(null),
      remove_fort: wipe({ fort: 'default' }),
      finish_sign_in: () => ({ fort_name: 'default' }),
      start_fort_login: () => ({ status: 'ready', auth_url: 'https://id.example.com/authorize', state: 's' }),
    });
  }, [waiting, signedIn] as const);
  return shell;
}

for (const [size, viewport] of SIZES) {
  test(`asks before signing out (${size})`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const shell = await start(page, 2);
    await page.goto(CHAT_PATH);
    await shell.waitForShell();
    const signOut = async () => {
      await page.getByRole('button', { name: 'Menu', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Sign out' }).click();
    };
    await signOut();
    await expect(dialog(page)).toContainText('Sign out?');
    await expect(dialog(page)).toContainText("2 messages haven't been sent. They will be deleted.");
    await page.screenshot({ path: info.outputPath(`sign-out-${size}.png`), animations: 'disabled' });
    await press(page, 'Cancel');
    await expect(dialog(page).getByRole('button')).toHaveCount(0);
    expect(await calls(page, 'oidc_logout')).toEqual([{ fort: FORT }]);
    await signOut();
    const reloaded = page.waitForEvent('load');
    await press(page, 'Sign out');
    await reloaded;
  });

  test(`asks before removing a fort (${size})`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const shell = await start(page, 1);
    await page.goto(CHAT_PATH);
    await shell.waitForShell();
    await page.locator('.app-launcher__trigger').click();
    await page.locator('.app-launcher [data-action="forts"]').click();
    await page.locator('[data-action="manage-forts"]').click();
    await page.locator('.fort-settings').getByRole('button', { name: 'More actions for Home Fort' }).click();
    await page.getByRole('menuitem', { name: 'Remove' }).click();
    await expect(dialog(page)).toContainText('Remove Home Fort?');
    await expect(dialog(page)).toContainText("1 message hasn't been sent. It will be deleted.");
    await page.screenshot({ path: info.outputPath(`remove-${size}.png`), animations: 'disabled' });
    await press(page, 'Cancel');
    expect(await calls(page, 'remove_fort')).toEqual([]);
  });

  test(`asks before another account signs in (${size})`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    await start(page, 2, false);
    await page.goto(`/forts/${FORT}/status`);
    await page.locator('void-input[name="fort_url"] input').fill('home.example');
    await page.locator('void-button[type="submit"]').first().click();
    await expect(page.locator('[data-action="reopen-browser"]')).toBeVisible();
    const held = () => page.evaluate((fort) => (window as any).__host.emit('workfort:signed-in', { fort, waiting: 2 }), FORT);
    await held();
    await expect(dialog(page)).toContainText('Use another account?');
    await expect(dialog(page)).toContainText("2 messages from the other account haven't been sent. They will be deleted.");
    await page.screenshot({ path: info.outputPath(`switch-${size}.png`), animations: 'disabled' });
    await press(page, 'Cancel');
    await expect.poll(() => calls(page, 'cancel_sign_in')).toEqual([{ fort: FORT }]);
    // The form is ready for another try.
    await expect(page.locator('[data-action="reopen-browser"]')).toHaveCount(0);
    await held();
    await press(page, 'Continue');
    await expect.poll(() => calls(page, 'finish_sign_in')).toEqual([{ fort: FORT, discard: 2 }]);
  });
}

// `TestWebOutboxOfflineNotice`: what a service's UI sees in a browser, where it says so itself.
test('a browser has no outbox', async ({ page }) => {
  const shell = new ShellHarness(page, 'web');
  await shell.install();
  await page.goto(CHAT_PATH);
  await shell.waitForShell();
  expect(await page.evaluate(() => '__WORKFORT_OUTBOX__' in window)).toBe(false);
});

test('an app has one', async ({ page }) => {
  const shell = await start(page, 0);
  await page.goto(CHAT_PATH);
  await shell.waitForShell();
  await page.evaluate(async () => {
    const box = await window.__WORKFORT_OUTBOX__!.open('sharkfin');
    await box.items();
  });
  expect(await calls(page, 'outbox_open')).toEqual([{ fort: FORT, service: 'sharkfin' }, { fort: FORT, service: 'sharkfin' }]);
});
