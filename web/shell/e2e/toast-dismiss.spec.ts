// SPDX-License-Identifier: Apache-2.0
/**
 * The toasts at the top right, and the banners and critical alerts at the top
 * centre, close on a right-click and with their own button.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';

const toast = (page: Page) => page.locator('void-toast', { hasText: 'Nexus disconnected' });

/** Whether the browser's menu was suppressed, for each right-click so far. */
const menusSuppressed = (page: Page) => page.evaluate(() => (window as any).__menusSuppressed);

async function recordMenus(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen: boolean[] = ((window as any).__menusSuppressed = []);
    window.addEventListener('contextmenu', (e) => seen.push(e.defaultPrevented));
  });
}

/** Opens the shell and disconnects a service, which shows a toast that stays. */
async function openWithToast(page: Page): Promise<void> {
  const h = new ShellHarness(page, 'web');
  await h.install();
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  // The first service list is in: only a later change shows a toast.
  await expect(page.locator('.synthetic-remote')).toBeVisible();
  await recordMenus(page);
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

const card = (page: Page) => page.locator('.shell-banners > void-banner');

async function openShell(page: Page): Promise<ShellHarness> {
  const h = new ShellHarness(page, 'web');
  await h.install();
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  await recordMenus(page);
  return h;
}

/** Each kind of card at the top centre. */
const CARDS: Record<string, (page: Page, h: ShellHarness) => Promise<unknown>> = {
  'an update banner': (page) =>
    page.evaluate(() => {
      // Busy, so the update shows a banner instead of reloading.
      const busy = document.createElement('div');
      busy.setAttribute('data-wf-busy', 'true');
      document.body.append(busy);
      window.dispatchEvent(
        new CustomEvent('workfort:update-available', {
          detail: { service: 'chat', label: 'Chat', version: '1.2.3', ui_hash: 'abc123' },
        }),
      );
    }),
  'a critical alert': (_page, h) => h.sendCritical('#human-needed', 'Approval link expires in 15 minutes'),
};

for (const [name, show] of Object.entries(CARDS)) {
  test(`a right-click dismisses ${name} and opens no browser menu`, async ({ page }) => {
    const h = await openShell(page);
    await show(page, h);
    await expect(card(page)).toHaveCount(1);
    await card(page).locator('void-banner-description').click({ button: 'right' });
    await expect(card(page)).toHaveCount(0);
    expect(await menusSuppressed(page)).toEqual([true]);
  });

  test(`a right-click on selected text keeps ${name} and the browser menu`, async ({ page }) => {
    const h = await openShell(page);
    await show(page, h);
    const text = card(page).locator('void-banner-description');
    await text.evaluate((el) => getSelection()!.selectAllChildren(el));
    await text.click({ button: 'right' });
    await expect.poll(() => menusSuppressed(page)).toEqual([false]);
    await expect(card(page)).toHaveCount(1);
  });
}

test('a right-click on a critical alert marks it read', async ({ page }) => {
  const h = await openShell(page);
  const id = await h.sendCritical('#human-needed', 'now');
  await expect(page.locator('.notification-badge')).toHaveText('1');
  await card(page).locator('void-banner-title').click({ button: 'right' });
  await expect(card(page)).toHaveCount(0);
  await expect(page.locator('.notification-badge')).toHaveCount(0);
  await expect.poll(() => h.isReadOnServer(id)).toBe(true);
});
