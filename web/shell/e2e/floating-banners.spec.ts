// SPDX-License-Identifier: Apache-2.0
/**
 * Shell banners float as cards over the top of the screen (#scope#1270): an
 * update-ready banner (`workfort:update-available`) must not push the nav bar
 * or the app content down, must sit above the nav bar and the mobile sidebar,
 * and must keep its Reload and Dismiss buttons working. Desktop and phone.
 *
 * Set `SCREENSHOT_DIR` to also save the banner in both colour schemes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';
import { saveSettings } from './settings';

const VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
} as const;

const banner = (page: Page) => page.locator('.shell-banners void-toast');

async function openShell(page: Page, scheme: 'light' | 'dark' = 'dark', path = CHAT_PATH): Promise<ShellHarness> {
  await saveSettings(page, { 'wf-theme': scheme });
  const h = new ShellHarness(page, 'web');
  await h.install();
  await page.goto(path);
  await h.waitForShell();
  return h;
}

/** Marks the shell busy (so the update shows a banner instead of reloading) and announces an update. */
async function announceUpdate(page: Page): Promise<void> {
  await page.evaluate(() => {
    const busy = document.createElement('div');
    busy.setAttribute('data-wf-busy', 'true');
    busy.id = 'test-busy';
    document.body.append(busy);
    window.dispatchEvent(
      new CustomEvent('workfort:update-available', {
        detail: { service: 'chat', label: 'Chat', version: '1.2.3', ui_hash: 'abc123' },
      }),
    );
  });
  await expect(banner(page)).toBeVisible();
}

async function tops(page: Page) {
  return page.evaluate(() => {
    const y = (sel: string) => document.querySelector(sel)!.getBoundingClientRect().top;
    return { nav: y('.shell-nav'), content: y('.shell-content') };
  });
}

for (const [name, viewport] of Object.entries(VIEWPORTS)) {
  test.describe(name, () => {
    test.use({ viewport });

    test('update banner floats over the shell without moving it', async ({ page }) => {
      await openShell(page);
      const before = await tops(page);
      await announceUpdate(page);

      expect(await tops(page)).toEqual(before);
      await expect(banner(page)).toHaveAttribute('role', 'group');
      // The container reads it out, politely.
      await expect(page.locator('.shell-banners [data-void-announcer="polite"]')).toContainText('Update ready for Chat');
      await expect(banner(page).locator('void-toast-title')).toHaveText('Update ready for Chat');

      const box = (await banner(page).boundingBox())!;
      expect(box.y).toBeLessThan(40);
      expect(box.x).toBeGreaterThan(0);
      expect(box.x + box.width).toBeLessThan(viewport.width);
      // Centred.
      expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThan(2);

      const stack = await page.evaluate(() => {
        const el = document.querySelector('.shell-banners')!;
        const cs = getComputedStyle(el);
        const card = document.querySelector('.shell-banners void-toast')!;
        const r = card.getBoundingClientRect();
        // The card, not the nav bar, is hit at its own centre.
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return {
          position: cs.position,
          topLayer: el.matches(':popover-open'),
          pointerEvents: cs.pointerEvents,
          cardPointerEvents: getComputedStyle(card).pointerEvents,
          hitInCard: Boolean(hit && card.contains(hit)),
        };
      });
      expect(stack).toEqual({
        position: 'fixed',
        topLayer: true,
        pointerEvents: 'none',
        cardPointerEvents: 'auto',
        hitInCard: true,
      });

      // Dismiss removes the card and still nothing moves.
      await banner(page).getByRole('button', { name: 'Dismiss' }).click();
      await expect(banner(page)).toHaveCount(0);
      expect(await tops(page)).toEqual(before);
    });

    test('Reload reloads the page', async ({ page }) => {
      await openShell(page);
      await announceUpdate(page);
      await expect(page.locator('#test-busy')).toHaveCount(1);
      await banner(page).locator('void-button').filter({ hasText: 'Reload' }).click();
      // A reload drops the injected busy marker.
      await expect(page.locator('#test-busy')).toHaveCount(0);
      await expect(page.locator('.notification-bell')).toBeVisible();
    });
  });
}

test.describe('mobile sidebar', () => {
  test.use({ viewport: VIEWPORTS.mobile, hasTouch: true });

  test('banner stays above the open sidebar overlay', async ({ page }) => {
    await page.addInitScript(() => {
      (globalThis as any).__syntheticRemoteSidebar = true;
    });
    await openShell(page, 'dark', `${CHAT_PATH}?channel=A`);
    await expect(page.locator('.synthetic-remote-sidebar')).toBeAttached();
    await page.locator('.shell-sidebar-toggle').click();
    await expect(page.locator('aside.shell-sidebar')).toHaveClass(/shell-sidebar--open/);
    // Wait for the slide-in to end, so the sidebar covers the top-left corner.
    await expect.poll(async () => (await page.locator('aside.shell-sidebar').boundingBox())?.x).toBe(0);
    await announceUpdate(page);
    const hitInCard = await page.evaluate(() => {
      const card = document.querySelector('.shell-banners void-toast')!;
      const r = card.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + 24, r.top + r.height / 2);
      return Boolean(hit && card.contains(hit));
    });
    expect(hitInCard).toBe(true);
  });
});

for (const scheme of ['light', 'dark'] as const) {
  test(`screenshots (${scheme})`, async ({ page }) => {
    const dir = process.env.SCREENSHOT_DIR;
    test.skip(!dir, 'SCREENSHOT_DIR not set');
    await page.setViewportSize(VIEWPORTS.desktop);
    await openShell(page, scheme);
    await announceUpdate(page);
    await page.screenshot({ path: `${dir}/floating-banner-desktop-${scheme}.png` });
    await page.setViewportSize(VIEWPORTS.mobile);
    await expect(banner(page)).toBeVisible();
    await page.screenshot({ path: `${dir}/floating-banner-mobile-${scheme}.png` });
  });
}
