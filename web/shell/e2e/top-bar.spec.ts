// SPDX-License-Identifier: Apache-2.0
/**
 * The top bar's own buttons (sidebar, bell, menu) keep their fill at rest, on
 * hover and while pressed, whatever Voidable's ghost buttons do. Ghost buttons
 * anywhere else, also in what the bar opens, follow Voidable.
 *
 * `TOP_BAR_SHOTS=<dir>` saves review screenshots.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';

const SHOTS = process.env.TOP_BAR_SHOTS;

const background = (button: Locator) => button.evaluate((e) => getComputedStyle(e).backgroundColor);

/** What the browser makes of the accent colour at `percent` strength. */
const accent = (page: Page, percent: number) =>
  page.evaluate((p) => {
    const probe = document.createElement('div');
    probe.style.background = `color-mix(in srgb, var(--void-color-accent) ${p}%, transparent)`;
    document.querySelector('void-nav-bar')!.append(probe);
    const color = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return color;
  }, percent);

for (const [theme, rest, hover] of [['dark', 8, 11], ['light', 6, 10]] as const) {
  test(`the top bar's buttons keep their fill (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.addInitScript((t) => localStorage.setItem('wf-theme', t), theme);
    const h = new ShellHarness(page, 'web');
    await h.install();
    await page.goto(CHAT_PATH);
    await h.waitForShell();

    const bar = page.locator('void-nav-bar');
    const bell = bar.locator('.notification-bell');
    const menu = bar.getByRole('button', { name: 'Menu', exact: true });
    const shot = async (state: string) => {
      if (SHOTS) await bar.screenshot({ path: `${SHOTS}/top-bar-${theme}-${state}.png` });
    };
    const [atRest, hovered, pressed] = [await accent(page, rest), await accent(page, hover), await accent(page, 14)];
    expect(new Set([atRest, hovered, pressed, 'rgba(0, 0, 0, 0)']).size).toBe(4);

    await expect.poll(() => background(bell)).toBe(atRest);
    await expect.poll(() => background(menu)).toBe(atRest);
    await shot('rest');

    for (const [name, button] of [['bell', bell], ['menu', menu]] as const) {
      await button.hover();
      await expect.poll(() => background(button), `${name} on hover`).toBe(hovered);
      await shot(`${name}-hover`);
      await page.mouse.down();
      await expect.poll(() => background(button), `${name} pressed`).toBe(pressed);
      await shot(`${name}-press`);
      // Released away from the button, so nothing opens.
      await page.mouse.move(640, 600);
      await page.mouse.up();
      await expect.poll(() => background(button), `${name} at rest again`).toBe(atRest);
    }

    // The rule stops at the bar's own buttons.
    const others = await page.evaluate(() => {
      const ghost = () => Object.assign(document.createElement('void-button'), { textContent: 'x' });
      const places = [document.body, document.querySelector('void-nav-bar .notification-dropdown')!];
      return places.map((place) => {
        const button = ghost();
        button.setAttribute('variant', 'ghost');
        place.append(button);
        const color = getComputedStyle(button).backgroundColor;
        button.remove();
        return color;
      });
    });
    expect(others).toEqual(['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 0)']);
  });
}
