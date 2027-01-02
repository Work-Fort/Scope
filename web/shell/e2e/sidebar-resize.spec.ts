// SPDX-License-Identifier: Apache-2.0
/**
 * Desktop sidebar is drag-resizable (`<void-sidebar resizable>` +
 * `<void-sidebar-separator>`), clamped to 180-480px, persisted per service in
 * the `scope` preferences, and stays a fixed overlay drawer on phones.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';
import { saveSettings } from './settings';

async function open(page: Page, scheme: 'light' | 'dark' = 'light') {
  await page.emulateMedia({ colorScheme: scheme });
  await page.addInitScript(() => {
    (globalThis as any).__syntheticRemoteSidebar = true;
  });
  await saveSettings(page, { 'wf-theme': scheme });
  const h = new ShellHarness(page, 'web');
  await h.install();
  await page.goto(`${CHAT_PATH}?channel=A`);
  await h.waitForShell();
  await expect(page.locator('.synthetic-remote-sidebar')).toBeAttached();
}

const sidebar = (page: Page) => page.locator('void-sidebar.shell-sidebar-frame');
const width = async (page: Page) => Math.round((await sidebar(page).boundingBox())!.width);
const prefs = (page: Page) =>
  page.evaluate(() => (window as any).__WORKFORT_PREFERENCES__.get('scope'));

async function dragTo(page: Page, dx: number) {
  const sep = page.locator('void-sidebar-separator');
  const b = (await sep.boundingBox())!;
  const x = b.x + b.width / 2;
  const y = b.y + b.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx / 2, y, { steps: 5 });
  await page.mouse.move(x + dx, y, { steps: 5 });
  await page.mouse.up();
}

test.describe('desktop', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('defaults to 240px with a separator', async ({ page }) => {
    await open(page);
    await expect.poll(() => width(page)).toBe(240);
    await expect(page.locator('void-sidebar-separator')).toBeVisible();
    await page.mouse.move(900, 600);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
    await page.screenshot({ path: 'test-results/sidebar-light-240.png' });
  });

  test('drag resizes, persists per service and survives reload without flash', async ({ page }) => {
    await open(page);
    await expect.poll(() => width(page)).toBe(240);
    await dragTo(page, 140);
    await expect.poll(() => width(page)).toBe(380);
    await expect.poll(async () => (await prefs(page)).sidebarWidths).toEqual({ chat: 380 });
    await page.mouse.move(900, 600);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
    await page.screenshot({ path: 'test-results/sidebar-light-380.png' });

    // First paint after reload already uses the saved width.
    await page.addInitScript(() => {
      (window as any).__firstWidths = [];
      const tick = () => {
        const el = document.querySelector('void-sidebar.shell-sidebar-frame');
        if (el) (window as any).__firstWidths.push(Math.round(el.getBoundingClientRect().width));
        if ((window as any).__firstWidths.length < 30) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    await page.reload();
    await expect.poll(() => width(page)).toBe(380);
    const seen = await page.evaluate(() => (window as any).__firstWidths as number[]);
    expect(seen.filter((w) => w !== 380 && w !== 0)).toEqual([]);
  });

  test('separator clears :focus-visible after a mouse drag, keeps it for keyboard focus', async ({ page }) => {
    await open(page);
    await dragTo(page, 40);
    const sep = page.locator('void-sidebar-separator');
    await expect.poll(() => sep.evaluate((el) => el.matches(':focus-visible'))).toBe(false);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('Tab');
    await sep.focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => sep.evaluate((el) => el.matches(':focus-visible'))).toBe(true);
  });

  test('clamps to 180px and 480px', async ({ page }) => {
    await open(page);
    await dragTo(page, -400);
    await expect.poll(() => width(page)).toBe(180);
    await expect.poll(async () => (await prefs(page)).sidebarWidths?.chat).toBe(180);
    await dragTo(page, 700);
    await expect.poll(() => width(page)).toBe(480);
    await expect.poll(async () => (await prefs(page)).sidebarWidths?.chat).toBe(480);
  });

  test('double-click and Enter restore the width attribute (the saved width)', async ({ page }) => {
    await open(page);
    await dragTo(page, 100);
    await expect.poll(() => width(page)).toBe(340);
    await expect.poll(async () => (await prefs(page)).sidebarWidths?.chat).toBe(340);
    // The saved width is passed back as `width`, so reset returns to it.
    await expect(sidebar(page)).toHaveAttribute('width', '340px');
    await page.locator('void-sidebar-separator').dblclick();
    await expect.poll(() => width(page)).toBe(340);
    await page.locator('void-sidebar-separator').focus();
    await page.keyboard.press('ArrowRight');
    await expect.poll(() => width(page)).toBe(350);
    // Each resize is saved and passed back as `width`, so Enter restores to the latest saved width.
    const saved = await width(page);
    await expect.poll(async () => (await prefs(page)).sidebarWidths.chat).toBe(saved);
    await page.keyboard.press('Enter');
    await expect.poll(() => width(page)).toBe(saved);
  });

  test('other services keep their own width; live sync from preferences', async ({ page }) => {
    await open(page);
    await page.evaluate(() =>
      (window as any).__WORKFORT_PREFERENCES__.patch('scope', { sidebarWidths: { flow: 300 } }, { immediate: true }),
    );
    await expect.poll(() => width(page)).toBe(240);
    await page.evaluate(() =>
      (window as any).__WORKFORT_PREFERENCES__.patch('scope', { sidebarWidths: { chat: 420 } }, { immediate: true }),
    );
    await expect.poll(() => width(page)).toBe(420);
    expect((await prefs(page)).sidebarWidths).toEqual({ flow: 300, chat: 420 });
  });

  test('dark scheme screenshots', async ({ page }) => {
    await open(page, 'dark');
    await expect.poll(() => width(page)).toBe(240);
    await page.mouse.move(900, 600);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
    await page.screenshot({ path: 'test-results/sidebar-dark-240.png' });
    await dragTo(page, 140);
    await expect.poll(() => width(page)).toBe(380);
    await page.mouse.move(900, 600);
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => {}))));
    await page.screenshot({ path: 'test-results/sidebar-dark-380.png' });
  });
});

// A touch-screen laptop: a desktop-wide window with a coarse pointer among the
// pointers. The separator may not cover the controls at the end of a row.
test.describe('desktop with a touch screen', () => {
  test.use({ viewport: { width: 1280, height: 800 }, hasTouch: true });

  /** Puts a 20px button in a sidebar row, 20-40px from the sidebar's right edge. */
  async function addTrailingButton(page: Page) {
    await page.locator('.shell-sidebar-content .mock-sidebar-channel').first().evaluate((row) => {
      const frame = row.closest('void-sidebar')!;
      const button = document.createElement('button');
      button.className = 'mock-trailing-button';
      button.setAttribute('aria-label', 'Star');
      button.style.cssText =
        'position:absolute;top:10px;width:20px;height:20px;padding:0;margin:0;border:0;';
      (row as HTMLElement).style.position = 'relative';
      row.append(button);
      const place = () => {
        const inset = row.getBoundingClientRect().right - frame.getBoundingClientRect().right;
        button.style.right = `${20 + inset}px`;
      };
      place();
      (window as any).__trailingClicks = 0;
      button.addEventListener('click', () => (window as any).__trailingClicks++);
    });
    return page.locator('.mock-trailing-button');
  }

  test('the separator does not cover controls near the right edge', async ({ page }) => {
    await open(page);
    expect(await page.evaluate(() => matchMedia('(any-pointer: coarse)').matches)).toBe(true);
    await expect.poll(() => width(page)).toBe(240);
    const button = await addTrailingButton(page);

    const frame = (await sidebar(page).boundingBox())!;
    const box = (await button.boundingBox())!;
    const right = frame.x + frame.width;
    expect(Math.round(right - box.x)).toBe(40);
    expect(Math.round(right - (box.x + box.width))).toBe(20);

    // Every part of the button gets the press, not only its centre.
    const y = box.y + box.height / 2;
    const xs = [box.x + 1, box.x + box.width / 2, box.x + box.width - 1];
    const hits = await page.evaluate(
      ({ xs, y }) => xs.map((x) => document.elementFromPoint(x, y)?.className ?? null),
      { xs, y },
    );
    expect(hits).toEqual(xs.map(() => 'mock-trailing-button'));

    for (const x of xs) await page.mouse.click(x, y);
    await expect.poll(() => page.evaluate(() => (window as any).__trailingClicks)).toBe(3);
    for (const x of xs) await page.touchscreen.tap(x, y);
    await expect.poll(() => page.evaluate(() => (window as any).__trailingClicks)).toBe(6);
    expect(await width(page)).toBe(240);
  });

  test('dragging the separator still resizes', async ({ page }) => {
    await open(page);
    await expect.poll(() => width(page)).toBe(240);
    await dragTo(page, 140);
    await expect.poll(() => width(page)).toBe(380);
    await expect.poll(async () => (await prefs(page)).sidebarWidths).toEqual({ chat: 380 });
  });
});

test.describe('mobile', () => {
  test.use({ viewport: { width: 390, height: 800 }, hasTouch: true });

  test('overlay drawer is not resizable', async ({ page }) => {
    await open(page);
    await expect(page.locator('void-sidebar-separator')).toHaveCount(0);
    await expect(sidebar(page)).not.toHaveAttribute('resizable', /.*/);
    await page.locator('.shell-sidebar-toggle').click();
    await expect(page.locator('aside.shell-sidebar')).toHaveClass(/shell-sidebar--open/);
    await expect.poll(async () => Math.round((await page.locator('aside.shell-sidebar').boundingBox())!.width)).toBeLessThanOrEqual(282);
    await expect.poll(async () => Math.round((await sidebar(page).boundingBox())!.width)).toBe(280);
  });
});
