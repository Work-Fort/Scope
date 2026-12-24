// SPDX-License-Identifier: Apache-2.0
/** The toasts at the top right close on a right-click and with their close button. */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';

const toast = (page: Page) => page.locator('void-toast', { hasText: 'Nexus disconnected' });

/** Whether the browser's menu was suppressed, for each right-click so far. */
const menusSuppressed = (page: Page) => page.evaluate(() => (window as any).__menusSuppressed);

/** Opens the shell and disconnects a service, which shows a toast that stays. */
async function openWithToast(page: Page): Promise<void> {
  const h = new ShellHarness(page, 'web');
  await h.install();
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  // The first service list is in: only a later change shows a toast.
  await expect(page.locator('.mock-chat')).toBeVisible();
  await page.evaluate(() => {
    const seen: boolean[] = ((window as any).__menusSuppressed = []);
    window.addEventListener('contextmenu', (e) => seen.push(e.defaultPrevented));
  });
  h.setNexusConnected(false);
  await expect(toast(page)).toBeVisible();
}

test('a right-click dismisses a toast and opens no browser menu', async ({ page }) => {
  await openWithToast(page);
  await toast(page).locator('void-toast-description').click({ button: 'right' });
  await expect(toast(page)).toHaveCount(0);
  expect(await menusSuppressed(page)).toEqual([true]);
});

test('the close button still dismisses a toast', async ({ page }) => {
  await openWithToast(page);
  await toast(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect(toast(page)).toHaveCount(0);
});

test('a right-click on selected toast text keeps the toast and the browser menu', async ({ page }) => {
  await openWithToast(page);
  const text = toast(page).locator('void-toast-description');
  await text.evaluate((el) => getSelection()!.selectAllChildren(el));
  await text.click({ button: 'right' });
  await expect.poll(() => menusSuppressed(page)).toEqual([false]);
  await expect(toast(page)).toBeVisible();
});
