// SPDX-License-Identifier: Apache-2.0
/**
 * The top bar's own buttons (sidebar, bell, menu) are plain Voidable ghost
 * buttons: transparent at rest and after a tap, and on hover and while pressed
 * the same as a ghost button anywhere else.
 *
 * `TOP_BAR_SHOTS=<dir>` saves review screenshots.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';
import { saveSettings } from './settings';

const SHOTS = process.env.TOP_BAR_SHOTS;
const TRANSPARENT = 'rgba(0, 0, 0, 0)';

const background = (button: Locator) => button.evaluate((e) => getComputedStyle(e).backgroundColor);

/** The smaller side of the touch area that Voidable lays over a small button, in rem (2.75rem is 44px at a 16px root). */
const tapSize = (button: Locator) =>
  button.evaluate((e) => {
    const area = getComputedStyle(e, '::after');
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
    return Math.min(parseFloat(area.width), parseFloat(area.height)) / rem;
  });

async function openShell(page: Page, theme: 'dark' | 'light', path = CHAT_PATH): Promise<ShellHarness> {
  await saveSettings(page, { 'wf-theme': theme });
  const h = new ShellHarness(page, 'web');
  await h.install();
  await page.goto(path);
  await h.waitForShell();
  return h;
}

/** The button's settled background on hover and while pressed. Releases away from it, so nothing opens. */
async function states(page: Page, button: Locator): Promise<{ hover: string; pressed: string }> {
  const settled = async () => {
    await button.evaluate((e) => Promise.allSettled(e.getAnimations().map((a) => a.finished)));
    return background(button);
  };
  await button.hover();
  await expect.poll(() => background(button)).not.toBe(TRANSPARENT);
  const hover = await settled();
  await page.mouse.down();
  await expect.poll(() => background(button)).not.toBe(hover);
  const pressed = await settled();
  await page.mouse.move(200, 600);
  await page.mouse.up();
  await expect.poll(() => background(button)).toBe(TRANSPARENT);
  return { hover, pressed };
}

for (const theme of ['dark', 'light'] as const) {
  test(`the top bar's bell and menu buttons are transparent at rest (${theme})`, async ({ page }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openShell(page, theme);

    const bar = page.locator('void-nav-bar');
    const bell = bar.locator('.notification-bell');
    const menu = bar.getByRole('button', { name: 'Menu', exact: true });
    for (const button of [bell, menu]) {
      await expect(button).toHaveAttribute('variant', 'ghost');
      await expect(button).toHaveCSS('background-color', TRANSPARENT);
      await expect(button).toHaveCSS('background-image', 'none');
    }
    if (SHOTS) {
      await page.screenshot({ path: `${SHOTS}/${info.project.name}/top-bar-${theme}-1440x900.png` });
      await bar.screenshot({ path: `${SHOTS}/${info.project.name}/top-bar-${theme}.png` });
    }

    // Hover and press come from Voidable: the same as a ghost button outside the bar.
    await page.evaluate(() => {
      const plain = Object.assign(document.createElement('void-button'), { id: 'plain-ghost', textContent: 'x' });
      plain.setAttribute('variant', 'ghost');
      plain.style.cssText = 'position: fixed; top: 50%; left: 50%; z-index: 9999';
      document.body.append(plain);
    });
    const plain = await states(page, page.locator('#plain-ghost'));
    expect(await states(page, bell), 'bell').toEqual(plain);
    expect(await states(page, menu), 'menu').toEqual(plain);
  });
}

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  for (const theme of ['dark', 'light'] as const) {
    test(`the top bar's sidebar, bell and menu buttons are transparent at rest and after a tap (${theme})`, async ({ page }, info) => {
      await page.addInitScript(() => {
        (globalThis as any).__syntheticRemoteSidebar = true;
      });
      const h = await openShell(page, theme, `${CHAT_PATH}?channel=A`);
      await h.waitForRemote('A');

      const bar = page.locator('void-nav-bar');
      const buttons = {
        bell: bar.locator('.notification-bell'),
        menu: bar.getByRole('button', { name: 'Menu', exact: true }),
        // Last: the open sidebar covers the bar.
        sidebar: bar.locator('.shell-sidebar-toggle'),
      };
      for (const [name, button] of Object.entries(buttons)) {
        await expect(button, name).toHaveAttribute('variant', 'ghost');
        await expect(button, name).toHaveCSS('background-color', TRANSPARENT);
        expect(await tapSize(button), `${name} tap size in rem`).toBeGreaterThanOrEqual(2.75);
      }
      if (SHOTS) await page.screenshot({ path: `${SHOTS}/${info.project.name}/top-bar-${theme}-390x844.png` });

      const opened = {
        bell: bar.locator('void-popover:has(.notification-bell)[open]'),
        menu: bar.locator('void-dropdown-menu[open]'),
        sidebar: page.locator('aside.shell-sidebar--open'),
      };
      for (const name of ['bell', 'menu', 'sidebar'] as const) {
        await buttons[name].tap();
        await expect(opened[name], `${name} opens`).toHaveCount(1);
        await expect(buttons[name], `${name} after a tap`).toHaveCSS('background-color', TRANSPARENT);
        if (name === 'sidebar') break;
        await page.keyboard.press('Escape');
        await expect(opened[name], `${name} closes`).toHaveCount(0);
        await expect(buttons[name], `${name} closed again`).toHaveCSS('background-color', TRANSPARENT);
      }
    });
  }
});
