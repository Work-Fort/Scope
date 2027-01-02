// SPDX-License-Identifier: Apache-2.0
/**
 * The shell's own pages scroll with a thin scrollbar on a clear track, in both
 * colour schemes, also where the web view would draw the classic wide one.
 *
 * Set `SCREENSHOT_DIR` to also save the pages at 1440×600.
 */
import { expect, test, type Page } from '@playwright/test';
import { FORT, ShellHarness } from './harness';
import { saveSettings } from './settings';

// Headless Chromium hides scrollbars.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const SHOTS = process.env.SCREENSHOT_DIR;
const SERVICES = Array.from({ length: 24 }, (_, i) => ({
  name: `service${i}`, label: `Service${i}`, route: `/service${i}`, base_url: `https://service${i}.example.com`,
  connected: i % 5 !== 0, ui: true, display: 'nav',
}));

/** The scrollbar of `selector` or its closest scrolling ancestor. */
const scrollbar = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((start) => {
    let el: HTMLElement | null = start as HTMLElement;
    const scrolls = (e: HTMLElement) => /auto|scroll/.test(getComputedStyle(e).overflowY) && e.scrollHeight > e.clientHeight;
    while (el && !scrolls(el)) el = el.parentElement;
    if (!el) throw new Error('nothing scrolls');
    const { borderLeftWidth, borderRightWidth, scrollbarWidth, scrollbarColor } = getComputedStyle(el);
    return {
      room: el.offsetWidth - el.clientWidth - parseFloat(borderLeftWidth) - parseFloat(borderRightWidth),
      // Either of these other than `auto` brings Chromium's arrows back.
      standard: [scrollbarWidth, scrollbarColor],
      track: getComputedStyle(el, '::-webkit-scrollbar-track').backgroundColor,
      thumb: getComputedStyle(el, '::-webkit-scrollbar-thumb').backgroundColor,
    };
  });

for (const theme of ['dark', 'light'] as const) {
  test(`${theme}: Service Status and Settings scroll with a thin bar on a clear track`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 600 });
    await saveSettings(page, { 'wf-theme': theme });
    const h = new ShellHarness(page, 'web');
    await h.install();
    h.serviceEntries = () => SERVICES;
    await page.goto(`/forts/${FORT}/status`);
    await h.waitForShell();
    await expect(page.locator('.service-status__table tbody tr')).toHaveCount(SERVICES.length);

    const expectThin = async (selector: string) => {
      const bar = await scrollbar(page, selector);
      expect(bar.room).toBe(8);
      expect(bar.standard).toEqual(['auto', 'auto']);
      expect(bar.track).toBe('rgba(0, 0, 0, 0)');
      expect(bar.thumb).toMatch(/ \/ 0\.\d+\)$|^rgba\(.+, 0\.\d+\)$/); // see-through, but not clear
    };
    await expectThin('.service-status__table');
    if (SHOTS) {
      await page.waitForTimeout(400); // let transitions settle
      await page.screenshot({ path: `${SHOTS}/${test.info().project.name}-status-${theme}.png` });
    }

    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await page.locator('void-dropdown-menu-item[value="settings"]').click();
    await page.locator('void-dialog.settings void-tabs-trigger[value="theme"]').click();
    await expect(page.locator('void-tabs-content[active] .theme-settings')).toBeVisible();
    await expectThin('void-tabs-content[active] > .settings-panel');
    if (SHOTS) {
      await page.waitForTimeout(400);
      await page.screenshot({ path: `${SHOTS}/${test.info().project.name}-settings-${theme}.png` });
    }
  });
}
