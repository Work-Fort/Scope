// SPDX-License-Identifier: Apache-2.0
/**
 * Phone-sized shell: Android Back (`workfort:android-back` from MainActivity)
 * and the browser's close request close the open overlay, then the channel
 * sidebar, and never navigate; a swipe toward its edge closes the sidebar.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';
import { saveSettings } from './settings';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: false });

function installSidebarFixture(): void {
  (globalThis as any).__syntheticRemoteSidebar = true;
}

/** The parts of `window.WorkFortAndroid` the shell calls unconditionally, plus Back interception. */
function installAndroidBridge(): void {
  const w = window as any;
  w.__intercept = [] as boolean[];
  w.WorkFortAndroid = {
    setBackInterceptEnabled: (on: boolean) => w.__intercept.push(on),
    openCustomTab: () => {},
    startNotificationService: () => {},
    stopNotificationService: () => {},
    getServiceStatus: () => '{}',
    requestBatteryOptimizationExemption: () => {},
    requestNotificationPermission: () => {},
    setSystemBarTheme: () => {},
    consumePendingCallbackUrl: () => '',
    consumePendingRoute: () => '',
  };
}

const sidebar = (page: Page) => page.locator('aside.shell-sidebar');
const intercept = (page: Page) => page.evaluate(() => (window as any).__intercept.at(-1) ?? false);
const androidBack = (page: Page) =>
  page.evaluate(() => window.dispatchEvent(new CustomEvent('workfort:android-back')));

async function openShell(page: Page, h: ShellHarness, android = false): Promise<void> {
  await page.goto(`${CHAT_PATH}?channel=A`);
  // The Android app gets notifications natively and opens no /ws/shell.
  if (android) await expect(page.locator('.notification-bell')).toBeVisible();
  else await h.waitForShell();
  await h.waitForRemote('A');
  await expect(page.locator('.synthetic-remote-sidebar')).toBeAttached();
}

async function openSidebar(page: Page): Promise<void> {
  await page.locator('.shell-sidebar-toggle').click();
  await expect(sidebar(page)).toHaveClass(/shell-sidebar--open/);
  // Wait for the slide-in to end, so the sidebar is where a finger lands.
  await expect
    .poll(async () => {
      const box = await sidebar(page).boundingBox();
      const width = page.viewportSize()!.width;
      return Boolean(box && box.x >= -1 && box.x + box.width <= width + 1);
    })
    .toBe(true);
}

/** A one-finger drag across the sidebar, through CDP (Chromium only). */
async function swipe(page: Page, fromX: number, toX: number, y: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const steps = 8;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: fromX, y }] });
  for (let i = 1; i <= steps; i++) {
    const x = fromX + ((toX - fromX) * i) / steps;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

test.describe('Android app', () => {
  let h: ShellHarness;

  test.beforeEach(async ({ page }) => {
    h = new ShellHarness(page, 'web');
    await h.install();
    await page.addInitScript(installSidebarFixture);
    await page.addInitScript(installAndroidBridge);
    await openShell(page, h, true);
  });

  test('Back closes the sidebar without navigating', async ({ page }) => {
    expect(await intercept(page)).toBe(false);
    await openSidebar(page);
    await expect.poll(() => intercept(page)).toBe(true);

    await androidBack(page);
    await expect(sidebar(page)).not.toHaveClass(/shell-sidebar--open/);
    await expect.poll(() => intercept(page)).toBe(false);

    const s = await h.snapshot();
    expect(s.nav.popstate).toBe(0);
    expect(s.pathname + s.search).toBe(`${CHAT_PATH}?channel=A`);
  });

  test('Back closes the open menu before the sidebar', async ({ page }) => {
    await openSidebar(page);
    const menu = page.locator('void-dropdown-menu');
    await menu.evaluate((el: any) => (el.open = true));
    await expect.poll(() => menu.evaluate((el: any) => el.open)).toBe(true);

    await androidBack(page);
    await expect.poll(() => menu.evaluate((el: any) => el.open)).toBe(false);
    await expect(sidebar(page)).toHaveClass(/shell-sidebar--open/);
    expect(await intercept(page)).toBe(true);

    await androidBack(page);
    await expect(sidebar(page)).not.toHaveClass(/shell-sidebar--open/);
    await expect.poll(() => intercept(page)).toBe(false);
    expect((await h.snapshot()).nav.popstate).toBe(0);
  });

  test('Back intercept follows a menu with the sidebar closed', async ({ page }) => {
    const menu = page.locator('void-dropdown-menu');
    await page.getByRole('button', { name: 'Menu' }).click();
    await expect.poll(() => menu.evaluate((el: any) => el.open)).toBe(true);
    await expect.poll(() => intercept(page)).toBe(true);

    await androidBack(page);
    await expect.poll(() => menu.evaluate((el: any) => el.open)).toBe(false);
    await expect.poll(() => intercept(page)).toBe(false);
  });
});

test.describe('swipe', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'touch input through CDP');

  for (const hand of ['right', 'left'] as const) {
    test(`${hand}-handed: swiping toward the docked edge closes the sidebar`, async ({ page }) => {
      const h = new ShellHarness(page, 'web');
      await h.install();
      await page.addInitScript(installSidebarFixture);
      await saveSettings(page, { 'wf-handedness': hand });
      await openShell(page, h);
      await openSidebar(page);

      const box = (await sidebar(page).boundingBox())!;
      const y = box.y + box.height / 2;
      const mid = box.x + box.width / 2;
      // Right-handed docks it on the left: swipe left. Left-handed: swipe right.
      const to = hand === 'right' ? box.x - 40 : box.x + box.width + 40;

      // The other way does not close it.
      await swipe(page, mid, hand === 'right' ? box.x + box.width + 40 : box.x - 40, y);
      await expect(sidebar(page)).toHaveClass(/shell-sidebar--open/);

      await swipe(page, mid, to, y);
      await expect(sidebar(page)).not.toHaveClass(/shell-sidebar--open/);
      expect((await h.snapshot()).nav.popstate).toBe(0);
    });
  }
});

test.describe('browser close request', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'CloseWatcher');

  test('Escape (the close request) closes the sidebar through CloseWatcher', async ({ page }) => {
    const h = new ShellHarness(page, 'web');
    await h.install();
    await page.addInitScript(installSidebarFixture);
    await openShell(page, h);
    expect(await page.evaluate(() => 'CloseWatcher' in window)).toBe(true);

    await openSidebar(page);
    await page.keyboard.press('Escape');
    await expect(sidebar(page)).not.toHaveClass(/shell-sidebar--open/);
    expect((await h.snapshot()).nav.popstate).toBe(0);

    // Reopened, it gets a fresh watcher.
    await openSidebar(page);
    await page.keyboard.press('Escape');
    await expect(sidebar(page)).not.toHaveClass(/shell-sidebar--open/);
  });
});
