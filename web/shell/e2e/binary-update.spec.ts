// SPDX-License-Identifier: Apache-2.0
/**
 * The restart banner after an upgrade on disk (`binary_update.rs`), in the
 * desktop shell with the Tauri IPC mocked.
 *
 * Set `SCREENSHOT_DIR` to also save the banner in both colour schemes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';

/** Answers `binary_update.rs`'s commands on top of the harness's IPC mock. */
function mockBinaryUpdate(): void {
  const w = window as any;
  const internals = w.__TAURI_INTERNALS__;
  const invoke = internals.invoke;
  w.__restarts = 0;
  internals.invoke = async (cmd: string, args: any) => {
    if (cmd === 'get_binary_updated') return true;
    if (cmd === 'restart_workfort') {
      w.__restarts += 1;
      return null;
    }
    return invoke(cmd, args);
  };
}

const card = (page: Page) => page.locator('.shell-banners > void-banner');

async function openShell(page: Page, scheme: 'light' | 'dark' = 'dark'): Promise<void> {
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
  const h = new ShellHarness(page, 'tauri');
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
