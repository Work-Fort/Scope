// SPDX-License-Identifier: Apache-2.0
/**
 * Settings → Notifications: how soon an item must be due to count on the
 * action badge, kept in Flow (`/v1/me/preferences`).
 *
 * Set `SCREENSHOT_DIR` to also save the tab in both themes and on a phone.
 */
import { expect, test } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';

test('Settings → Notifications picks the due window of the action badge', async ({ page }) => {
  const h = new ShellHarness(page, 'web');
  await h.install();
  h.serviceEntries = () => [
    { name: 'chat', label: 'Chat', route: '/chat', connected: true, ui: true, version: '1.0.0', display: 'nav' },
    { name: 'flow', label: 'Flow', route: '/flow', connected: true, ui: false, display: 'nav', notification_path: '/n' },
  ];
  let stored: string | undefined;
  let fail = false;
  await page.route(
    (url) => url.pathname === `/forts/${FORT}/api/flow/v1/me/preferences`,
    (route) => {
      if (route.request().method() === 'PATCH') {
        if (fail) return route.fulfill({ status: 500, json: {} });
        const body = route.request().postDataJSON();
        stored = body.clear_badge_due_within ? undefined : body.preferences.badge_due_within;
      }
      return route.fulfill({ json: { preferences: stored ? { badge_due_within: stored } : {} } });
    },
  );
  await page.goto(CHAT_PATH);
  await h.waitForShell();

  const open = async () => {
    await page.getByRole('button', { name: 'Menu' }).click();
    await page.getByText('Settings…').click();
    await page.locator('void-tabs-trigger[value="notifications"]').click();
  };
  await open();
  const select = page.getByRole('combobox', { name: 'Count items due within' });
  await expect(select).toHaveValue('any');
  await expect(page.getByText('Overdue items and items with no due date always count.')).toBeVisible();

  await select.selectOption({ label: '24 hours' });
  await expect.poll(() => stored).toBe('86400s');
  await expect(select).toHaveValue('86400');

  // A choice that Flow does not take goes back to the stored one.
  fail = true;
  await select.selectOption({ label: '1 week' });
  await expect(page.getByText('Could not save which items the badge counts')).toBeVisible();
  await expect(select).toHaveValue('86400');
  fail = false;

  const dir = process.env.SCREENSHOT_DIR;
  if (dir) {
    for (const scheme of ['dark', 'light']) {
      await page.locator('void-tabs-trigger[value="general"]').click();
      await page.locator(`void-segmented-control[aria-label="Colour scheme"] void-segmented-control-item[value="${scheme}"]`).click();
      await page.locator('void-tabs-trigger[value="notifications"]').click();
      await expect(select).toHaveValue('86400');
      await page.screenshot({ path: `${dir}/badge-window-${scheme}.png` });
    }
    await page.setViewportSize({ width: 390, height: 800 });
    await page.screenshot({ path: `${dir}/badge-window-phone.png` });
  }

  // Still there after a reload.
  await page.reload();
  await h.waitForShell();
  await open();
  await expect(select).toHaveValue('86400');
});
