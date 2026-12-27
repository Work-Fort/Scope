// SPDX-License-Identifier: Apache-2.0
/**
 * A two-finger pinch steps the shell's text size, but not when a finger starts
 * inside an element whose `touch-action` disables pinch zoom, also in a shadow tree.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';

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

/** Puts `first` down, then `second`, and moves them 60px apart. */
async function pinch(page: Page, first: typeof LEFT, second: typeof LEFT): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const a = { ...first, id: 0 };
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', touchPoints: (typeof a)[]) =>
    cdp.send('Input.dispatchTouchEvent', { type, touchPoints });
  const away = second.x >= first.x ? 1 : -1;
  await send('touchStart', [a]);
  await send('touchStart', [a, { ...second, id: 1 }]);
  for (let moved = 10; moved <= 60; moved += 10) {
    await send('touchMove', [a, { ...second, x: second.x + away * moved, id: 1 }]);
  }
  await send('touchEnd', []);
}

const savedScale = (page: Page) => page.evaluate(() => localStorage.getItem('wf-text-scale'));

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
