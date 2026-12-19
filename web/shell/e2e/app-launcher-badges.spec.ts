// SPDX-License-Identifier: Apache-2.0
/**
 * Per-app open-action badges on the 9-dot app launcher, fed by the services'
 * `{"type":"badge","count":N}` notification frames: on the web through the
 * `service_badges` / `service_badge` shell WS frames, on desktop through
 * `get_service_badges` + the `workfort://service-badge` event. Independent of
 * the bell's read state.
 *
 * Set `SCREENSHOT_DIR` to also save the trigger and the opened launcher in
 * both colour schemes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';

const SERVICES = [
  { name: 'chat', label: 'Chat', route: '/chat', connected: true, ui: true, version: '1.0.0', display: 'nav' },
  { name: 'flow', label: 'Flow', route: '/flow', connected: true, ui: true, display: 'nav', notification_path: '/notifications/subscribe' },
  { name: 'hive', label: 'Hive', route: '/hive', connected: true, ui: true, display: 'nav' },
  { name: 'nexus', label: 'Nexus', route: '/nexus', connected: false, ui: true, display: 'nav' },
];

const trigger = (page: Page) => page.locator('.app-launcher__trigger');
const flowTile = (page: Page) => page.locator('.app-launcher__tile[data-service="flow"]');

for (const scheme of ['light', 'dark'] as const) {
  test(`web: launcher shows Flow's open actions (${scheme})`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
    const h = new ShellHarness(page, 'web');
    await h.install();
    h.serviceEntries = () => SERVICES;
    await page.goto(CHAT_PATH);
    await h.waitForShell();

    await expect(page.locator('.app-launcher__trigger-badge')).toHaveCount(0);
    h.sendShellFrame({ type: 'service_badges', data: { flow: 3 } });
    await expect(page.locator('.app-launcher__trigger-badge')).toBeVisible();
    await expect(trigger(page)).toHaveAttribute('aria-label', 'Open app launcher, 3 open actions');

    const dir = process.env.SCREENSHOT_DIR;
    if (dir) {
      await page.locator('.shell-nav').screenshot({ path: `${dir}/app-launcher-trigger-${scheme}.png` });
    }

    await trigger(page).click();
    await expect(flowTile(page).locator('.app-launcher__badge')).toHaveText('3');
    await expect(flowTile(page)).toHaveAttribute('aria-label', 'Flow, 3 open actions');
    await expect(page.locator('.app-launcher__tile[data-service="hive"] .app-launcher__badge')).toHaveCount(0);

    if (dir) {
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${dir}/app-launcher-open-${scheme}.png`, clip: { x: 0, y: 0, width: 480, height: 420 } });
    }

    h.sendShellFrame({ type: 'service_badge', data: { service: 'flow', count: 0 } });
    await expect(flowTile(page).locator('.app-launcher__badge')).toHaveCount(0);
    await expect(page.locator('.app-launcher__trigger-badge')).toHaveCount(0);
  });
}

test('desktop: hydrates from get_service_badges and follows workfort://service-badge', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('__mock_service_badges', JSON.stringify({ flow: 2 })));
  const h = new ShellHarness(page, 'tauri');
  await h.install();
  h.serviceEntries = () => SERVICES;
  await page.goto(CHAT_PATH);
  await h.waitForShell();

  await expect(trigger(page)).toHaveAttribute('aria-label', 'Open app launcher, 2 open actions');
  await expect
    .poll(() => page.evaluate(() => (window as any).__tauriListening('workfort://service-badge')))
    .toBe(true);
  await page.evaluate(() => (window as any).__tauriEmit('workfort://service-badge', { service: 'flow', count: 120 }));
  await trigger(page).click();
  await expect(flowTile(page).locator('.app-launcher__badge')).toHaveText('99+');
});
