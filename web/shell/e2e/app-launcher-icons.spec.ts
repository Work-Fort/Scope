// SPDX-License-Identifier: Apache-2.0
/**
 * Icons that services name in their discovery entry, in the 9-dot app launcher.
 *
 * Set `SCREENSHOT_DIR` to also save the opened launcher in both colour schemes.
 */
import { expect, test } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';
import { saveSettings } from './settings';

const KEYS = ['gauge', 'git-branch', 'hexagon', 'mail', 'message-circle', 'network', 'package', 'rocket', 'server', 'shield', 'workflow'];
const app = (name: string, label: string, icon?: string) => ({
  name, label, route: `/${name}`, connected: true, ui: true, display: 'nav', ...(icon ? { icon } : {}),
});
const SERVICES = [
  app('chat', 'Chat', 'message-circle'),
  ...KEYS.map((key, i) => app(`app${i}`, key, key)),
  app('newer', 'Unknown key', 'no-such-icon'),
  app('older', 'No key'),
];

for (const scheme of ['light', 'dark'] as const) {
  test(`launcher shows the icons services name (${scheme})`, async ({ page }, info) => {
    await saveSettings(page, { 'wf-theme': scheme });
    const h = new ShellHarness(page, 'web');
    await h.install();
    h.serviceEntries = () => SERVICES;
    await page.goto(CHAT_PATH);
    await h.waitForShell();
    await page.locator('.app-launcher__trigger').click();

    const icon = (name: string) => page.locator(`.app-launcher__tile[data-service="${name}"] .app-launcher__icon > svg`);
    for (const [i, key] of KEYS.entries()) await expect(icon(`app${i}`)).toHaveAttribute('data-icon', key);
    await expect(icon('chat')).toHaveAttribute('data-icon', 'message-circle');
    await expect(icon('newer')).toHaveAttribute('data-icon', 'generic');
    await expect(icon('older')).toHaveAttribute('data-icon', 'generic');

    const dir = process.env.SCREENSHOT_DIR;
    if (dir) {
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${dir}/app-launcher-icons-${info.project.name}-${scheme}.png`, clip: { x: 0, y: 0, width: 480, height: 640 } });
    }
  });
}
