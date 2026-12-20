// SPDX-License-Identifier: Apache-2.0
/**
 * Scope Desktop update notifications (#scope#1356), in the desktop shell with
 * the Tauri IPC mocked: the update checker (`app_update.rs`) reports a newer
 * release; the shell shows a floating update card, "View update" opens
 * Settings > About with the Linux `paru -S workfort` command and the release
 * notes, and closing the card dismisses that version.
 *
 * Set `SCREENSHOT_DIR` to also save the card and Settings > About in both
 * colour schemes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';

const STATE = {
  current_version: 'v0.37.0',
  platform: 'linux',
  latest: {
    version: 'v0.38.0',
    release_url: 'https://github.com/Work-Fort/Scope/releases/tag/v0.38.0',
    download_url: 'https://github.com/Work-Fort/Scope/releases/tag/v0.38.0',
    asset_name: null,
  },
  update_available: true,
  dismissed: false,
  dismissed_version: null,
  checking: false,
  last_checked_at: Date.UTC(2026, 11, 19, 14, 30),
  last_error: null,
};

/** Answers the update checker's commands on top of the harness's IPC mock. */
function mockUpdateChecker(state: typeof STATE): void {
  const w = window as any;
  const internals = w.__TAURI_INTERNALS__;
  const invoke = internals.invoke;
  w.__updateDismissed = [] as unknown[];
  internals.invoke = async (cmd: string, args: any) => {
    switch (cmd) {
      case 'get_app_update_state':
      case 'check_for_app_update':
        return state;
      case 'dismiss_app_update':
        w.__updateDismissed.push(args.version);
        return { ...state, dismissed: true, dismissed_version: args.version };
      default:
        return invoke(cmd, args);
    }
  };
}

const card = (page: Page) => page.locator('.shell-banners > void-banner');

async function openShell(page: Page, scheme: 'light' | 'dark' = 'dark'): Promise<ShellHarness> {
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
  const h = new ShellHarness(page, 'tauri');
  await h.install();
  await page.addInitScript(mockUpdateChecker, STATE);
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  return h;
}

test.use({ viewport: { width: 1280, height: 800 } });

test('shows the update card and opens Settings > About from it', async ({ page }) => {
  await openShell(page);
  await expect(card(page)).toBeVisible();
  await expect(card(page)).toContainText('WorkFort v0.38.0 is available');
  await expect(card(page)).toContainText('You have v0.37.0');

  await card(page).getByText('View update').click();
  const about = page.locator('[data-app-update]').first();
  await expect(about).toBeVisible();
  await expect(page.locator('[data-app-update="latest"]')).toHaveText('v0.38.0');
  await expect(page.locator('[data-app-update="command"]')).toHaveText('paru -S workfort');
  await expect(page.locator('[data-app-update="notes"]')).toHaveText("What's new in v0.38.0");
});

test('closing the card dismisses the version', async ({ page }) => {
  await openShell(page);
  await expect(card(page)).toBeVisible();
  await card(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect(card(page)).toHaveCount(0);
  // The card goes away before the dismiss command reaches the IPC mock.
  await expect.poll(() => page.evaluate(() => (window as any).__updateDismissed)).toEqual(['v0.38.0']);
});

for (const scheme of ['light', 'dark'] as const) {
  test(`screenshots (${scheme})`, async ({ page }) => {
    const dir = process.env.SCREENSHOT_DIR;
    test.skip(!dir, 'SCREENSHOT_DIR not set');
    await openShell(page, scheme);
    await expect(card(page)).toBeVisible();
    await page.screenshot({ path: `${dir}/app-update-card-${scheme}.png` });
    await card(page).getByText('View update').click();
    await expect(page.locator('[data-app-update="command"]')).toBeVisible();
    // Let the dialog's opening animation finish.
    await page.waitForTimeout(800);
    await page.screenshot({ path: `${dir}/app-update-about-${scheme}.png` });
  });
}
