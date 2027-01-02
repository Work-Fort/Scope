// SPDX-License-Identifier: Apache-2.0
/**
 * Settings > General > Touch interface: `data-void-touch="on"` on `<html>`,
 * kept by the app's host and there before anything is painted.
 *
 * `TOUCH_SHOTS=<dir>` saves review screenshots with the switch off and on.
 */
import { devices, expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';

const SHOTS = process.env.TOUCH_SHOTS;
const html = (page: Page) => page.locator('html');
const toggle = (page: Page) => page.locator('void-dialog.settings').getByRole('switch', { name: 'Touch interface' });

async function openSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.locator('void-dropdown-menu-item[value="settings"]').click();
  await expect(page.locator('void-dialog.settings').getByText('Menu side', { exact: true })).toBeVisible();
}

/** `settings`: what the app's host keeps. Without it the shell runs in a plain browser. */
async function start(page: Page, settings?: Map<string, string>): Promise<ShellHarness> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  // What <html> had when the shell put its first element in the page.
  await page.addInitScript(() => {
    new MutationObserver((_, observer) => {
      if (!document.getElementById('app')?.firstElementChild) return;
      (window as any).__touchAtFirstRender = document.documentElement.getAttribute('data-void-touch');
      observer.disconnect();
    }).observe(document, { childList: true, subtree: true });
  });
  if (settings) {
    await page.addInitScript(() => {
      (window as any).__WORKFORT_HOST__ = {
        version: 1, transport: 'loopback', platform: 'desktop', token: 'page-token-of-the-test',
        capabilities: ['get_oidc_session', 'check_oidc_session', 'get_shell_preferences', 'set_shell_preferences'],
      };
    });
  }
  const h = new ShellHarness(page, 'web');
  await h.install();
  if (settings) {
    await page.route('**/_host/invoke', async (route) => {
      const { command, args } = route.request().postDataJSON();
      if (command === 'get_shell_preferences') return route.fulfill({ json: { preferences: Object.fromEntries(settings) } });
      if (command === 'check_oidc_session') return route.fulfill({ json: { authenticated: true, identity: { role: 'user' } } });
      if (command === 'set_shell_preferences') {
        for (const [k, v] of Object.entries(args.changes as Record<string, string | null>)) {
          if (v === null) settings.delete(k);
          else settings.set(k, v);
        }
      }
      return route.fulfill({ json: null });
    });
  }
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  return h;
}

const atFirstRender = (page: Page) => page.evaluate(() => (window as any).__touchAtFirstRender);
const inBrowser = (page: Page) => page.evaluate(() => [localStorage.getItem('wf-touch'), sessionStorage.getItem('wf-touch')]);

test('switches at once and is set before the first render after a reload', async ({ page, browserName }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const settings = new Map<string, string>();
  const h = await start(page, settings);
  const shot = async (name: string) => {
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/touch-${name}-${browserName}.png` });
  };
  const height = async () => (await page.locator('void-segmented-control[aria-label="Menu side"]').boundingBox())!.height;
  expect(await atFirstRender(page)).toBeNull();
  await openSettings(page);
  await expect(toggle(page)).not.toBeChecked();
  await expect(html(page)).not.toHaveAttribute('data-void-touch');
  const small = await height();
  await shot('off');

  await toggle(page).click();
  await expect(toggle(page)).toBeChecked();
  await expect(html(page)).toHaveAttribute('data-void-touch', 'on');
  await expect.poll(height).toBeGreaterThan(small);
  await expect.poll(() => settings.get('wf-touch')).toBe('on');
  expect(await inBrowser(page)).toEqual([null, null]);
  await shot('on');

  await page.reload();
  await h.waitForShell();
  expect(await atFirstRender(page)).toBe('on');
  await openSettings(page);
  await expect(toggle(page)).toBeChecked();
  await toggle(page).click();
  await expect(html(page)).not.toHaveAttribute('data-void-touch');
  await expect.poll(() => settings.has('wf-touch')).toBe(false);
});

test('in a browser it switches at once, and the browser keeps nothing', async ({ page }) => {
  const h = await start(page);
  await openSettings(page);
  await toggle(page).click();
  await expect(html(page)).toHaveAttribute('data-void-touch', 'on');
  expect(await inBrowser(page)).toEqual([null, null]);
  await page.reload();
  await h.waitForShell();
  await expect(html(page)).not.toHaveAttribute('data-void-touch');
});

test.describe('on a phone', () => {
  const { viewport, hasTouch, isMobile } = devices['Pixel 7'];
  test.use({ viewport, hasTouch, isMobile });

  test('has no switch, as Voidable is big there without it', async ({ page }) => {
    await start(page);
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    await openSettings(page);
    await expect(toggle(page)).toHaveCount(0);
  });
});
