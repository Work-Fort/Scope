// SPDX-License-Identifier: Apache-2.0
/**
 * A two-finger pinch steps the shell's text size, but not when a finger starts
 * inside an element whose `touch-action` disables pinch zoom, also in a shadow tree.
 * On the top bar it never zooms the viewport either, however close the fingers start.
 */
import { devices, expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';
import { savedSettings } from './settings';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: false });
test.skip(({ browserName }) => browserName !== 'chromium', 'touches go through CDP, which only Chromium has');

const LEFT = { x: 100, y: 400 };
const RIGHT = { x: 290, y: 400 };

/** Covers the shell with a plain left half and, on the right, a stage in a shadow tree. */
async function cover(page: Page, touchAction: string): Promise<void> {
  await page.evaluate((action) => {
    const layer = document.createElement('div');
    layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#fff';
    const host = document.createElement('div');
    host.style.cssText = 'position:absolute;inset:0 0 0 50%';
    host.attachShadow({ mode: 'open' }).innerHTML =
      `<div style="height:100%;touch-action:${action}"><p style="height:100%;margin:0">stage</p></div>`;
    layer.append(host);
    document.body.append(layer);
  }, touchAction);
}

/** Puts `first` down, then `second`, and moves them `spread` px further apart. */
async function pinch(page: Page, first: typeof LEFT, second: typeof LEFT, spread = 60): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const a = { ...first, id: 0 };
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', touchPoints: (typeof a)[]) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  const away = second.x >= first.x ? 1 : -1;
  await send('touchStart', [a]);
  await send('touchStart', [a, { ...second, id: 1 }]);
  for (let moved = 10; moved <= spread; moved += 10) {
    await send('touchMove', [a, { ...second, x: second.x + away * moved, id: 1 }]);
  }
  await send('touchEnd', []);
}

const savedScale = (page: Page) => savedSettings(page).get('wf-text-scale') ?? null;

for (const { action, steps } of [
  { action: 'auto', steps: true },
  { action: 'pan-y pinch-zoom', steps: true },
  { action: 'none', steps: false },
  { action: 'pan-y', steps: false },
]) {
  for (const [name, first, second] of [
    ['first', RIGHT, LEFT],
    ['second', LEFT, RIGHT],
  ] as const) {
    test(`${name} finger on touch-action: ${action} ${steps ? 'steps' : 'leaves'} the text size`, async ({ page }) => {
      const h = new ShellHarness(page, 'web');
      await h.install();
      await page.goto(`${CHAT_PATH}?channel=A`);
      await h.waitForShell();
      await cover(page, action);
      await pinch(page, first, second);
      if (steps) await expect.poll(() => savedScale(page)).not.toBeNull();
      else expect(await savedScale(page)).toBeNull();
    });
  }
}

test.describe('on the top bar', () => {
  // A phone's viewport: Chromium zooms only that by touch. Its page forbids zoom, but
  // WebKitGTK ignores that, so the test takes it away.
  const { viewport, deviceScaleFactor, userAgent } = devices['Pixel 7'];
  test.use({ viewport, deviceScaleFactor, userAgent, isMobile: true });

  /** Chromium zooms only when the fingers end up well apart. */
  const SPREAD = 240;

  const open = async (page: Page) => {
    const h = new ShellHarness(page, 'web');
    await h.install();
    await page.addInitScript(() => {
      new MutationObserver((_, observer) => {
        const meta = document.querySelector('meta[name=viewport]');
        if (!meta) return;
        observer.disconnect();
        meta.setAttribute('content', 'width=device-width, initial-scale=1');
      }).observe(document, { childList: true, subtree: true });
    });
    await page.goto(`${CHAT_PATH}?channel=A`);
    await h.waitForShell();
    const bar = page.locator('void-nav-bar');
    const box = (await bar.boundingBox())!;
    return { menu: bar.getByRole('button', { name: 'Menu', exact: true }), y: box.y + box.height / 2, width: box.width };
  };

  const zoom = (page: Page) =>
    page.evaluate(() => {
      const root = document.documentElement;
      return {
        scale: visualViewport!.scale,
        wider: root.scrollWidth > root.clientWidth,
        taller: root.scrollHeight > root.clientHeight,
      };
    });

  for (const [name, gap, saved] of [['far apart', 100, '1.40'], ['close together', 10, null]] as const) {
    test(`fingers ${name} don't zoom the viewport`, async ({ page }) => {
      const { menu, y, width } = await open(page);
      const x = (width - gap - SPREAD) / 2;
      await pinch(page, { x, y }, { x: x + gap, y }, SPREAD);
      await expect.poll(() => savedScale(page)).toBe(saved);
      expect(await zoom(page)).toEqual({ scale: 1, wider: false, taller: false });

      await expect(menu).toBeInViewport({ ratio: 1 });
      await menu.tap();
      await expect(page.getByRole('menuitem').first()).toBeVisible();
    });
  }
});
