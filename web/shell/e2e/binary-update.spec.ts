// SPDX-License-Identifier: Apache-2.0
/**
 * The restart banner after an upgrade on disk, in the
 * desktop shell with the app's commands mocked.
 *
 * Set `SCREENSHOT_DIR` to also save the banner in both colour schemes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';
import { saveSettings } from './settings';

/** Answers the commands for a replaced binary on top of the harness's app. */
function mockBinaryUpdate(): void {
  const w = window as any;
  w.__restarts = 0;
  Object.assign(w.__host.commands, {
    get_binary_updated: () => true,
    restart_workfort: () => void (w.__restarts += 1),
  });
}

const card = (page: Page) => page.locator('.shell-banners void-toast');

async function openShell(page: Page, scheme: 'light' | 'dark' = 'dark'): Promise<void> {
  await saveSettings(page, { 'wf-theme': scheme });
  const h = new ShellHarness(page, 'desktop');
  await h.install();
  await page.addInitScript(mockBinaryUpdate);
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  await expect(card(page)).toBeVisible();
}

test.use({ viewport: { width: 1280, height: 800 } });

test('Restart restarts WorkFort', async ({ page }) => {
  await openShell(page);
  await expect(card(page)).toContainText('WorkFort was updated on disk. Restart to use the new version.');
  await card(page).getByText('Restart', { exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).__restarts)).toBe(1);
});

test('the banner can be dismissed', async ({ page }) => {
  await openShell(page);
  await card(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect(card(page)).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).__restarts)).toBe(0);
});

for (const scheme of ['light', 'dark'] as const) {
  test(`screenshots (${scheme})`, async ({ page }) => {
    const dir = process.env.SCREENSHOT_DIR;
    test.skip(!dir, 'SCREENSHOT_DIR not set');
    await openShell(page, scheme);
    await page.screenshot({ path: `${dir}/binary-update-banner-${scheme}.png` });
  });
}
