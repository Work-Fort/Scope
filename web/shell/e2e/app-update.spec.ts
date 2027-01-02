// SPDX-License-Identifier: Apache-2.0
/**
 * Scope Desktop update notifications (#scope#1356), in the desktop shell with
 * the app's commands mocked: the update checker reports a newer
 * release; the shell shows a floating update card, "View update" opens
 * Settings > About with the update command that the app found for this Linux
 * distribution, if any, and the release notes, and closing the card dismisses that version.
 *
 * Set `SCREENSHOT_DIR` to also save the card and Settings > About in both
 * colour schemes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';
import { saveSettings } from './settings';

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
  update_command: { command: 'paru -S workfort', caption: 'Run in a terminal (Omarchy):' } as {
    command: string;
    caption: string;
  } | null,
  dismissed: false,
  dismissed_version: null,
  checking: false,
  last_checked_at: Date.UTC(2026, 11, 19, 14, 30),
  last_error: null,
};

/** Answers the update checker's commands on top of the harness's app. */
function mockUpdateChecker(state: typeof STATE): void {
  const w = window as any;
  w.__updateDismissed = [] as unknown[];
  Object.assign(w.__host.commands, {
    get_app_update_state: () => state,
    check_for_app_update: () => state,
    dismiss_app_update: ({ version }: any) => {
      w.__updateDismissed.push(version);
      return { ...state, dismissed: true, dismissed_version: version };
    },
  });
}

const card = (page: Page) => page.locator('.shell-banners void-toast');

async function openShell(page: Page, scheme: 'light' | 'dark' = 'dark', state = STATE): Promise<ShellHarness> {
  await saveSettings(page, { 'wf-theme': scheme });
  const h = new ShellHarness(page, 'desktop');
  await h.install();
  await page.addInitScript(mockUpdateChecker, state);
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
  await expect(page.locator('[data-app-update-row="command"]')).toContainText('Run in a terminal (Omarchy):');
  await expect(page.locator('[data-app-update="notes"]')).toHaveText("What's new in v0.38.0");
});

test('keeps the update command clear of its Copy button', async ({ page }) => {
  await openShell(page);
  await card(page).getByText('View update').click();
  const command = page.locator('[data-app-update="command"]');
  const copy = page.locator('[data-app-update="copy"]');
  await expect(copy).toBeVisible();
  // Polled: the dialog scales while it opens.
  await expect
    .poll(async () => {
      const [text, button] = [await command.boundingBox(), await copy.boundingBox()];
      return text && button ? button.x - (text.x + text.width) : 0;
    })
    .toBeGreaterThanOrEqual(12);
  const [text, button] = [(await command.boundingBox())!, (await copy.boundingBox())!];
  expect(Math.abs(text.y + text.height / 2 - (button.y + button.height / 2))).toBeLessThan(4); // one line
});

test('hides the update row when the app knows no command for this distribution', async ({ page }) => {
  await openShell(page, 'dark', { ...STATE, update_command: null });
  await card(page).getByText('View update').click();
  await expect(page.locator('[data-app-update="latest"]')).toHaveText('v0.38.0');
  await expect(page.locator('[data-app-update="notes"]')).toBeVisible();
  await expect(page.locator('[data-app-update-row="command"], [data-app-update-row="download"]')).toHaveCount(0);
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
