// SPDX-License-Identifier: Apache-2.0
/**
 * Per-application notification sounds: Settings → Notifications offers App
 * sound / System default / Muted per app, the frozen `__WORKFORT_SOUNDS__`
 * bridge is installed, and a live notification fetches the app's declared
 * `.wav` through `/forts/<fort>/api/<service>/ui/...`.
 *
 * Set `SCREENSHOT_DIR` to also save the Notifications tab in both themes.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';

const CHIME = readFileSync(new URL('./fixtures/chime.wav', import.meta.url));

async function openNotificationsTab(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByText('Settings…').click();
  await page.locator('void-tabs-trigger[value="notifications"]').click();
  await expect(page.locator('void-tabs-content[value="notifications"] void-rows').last()).toBeVisible();
}

async function setScheme(page: Page, scheme: 'light' | 'dark'): Promise<void> {
  await page.locator('void-tabs-trigger[value="general"]').click();
  await page.locator(`void-segmented-control[aria-label="Colour scheme"] void-segmented-control-item[value="${scheme}"]`).click();
  await page.locator('void-tabs-trigger[value="notifications"]').click();
}

test('Settings → Notifications sets a per-app sound and live notifications use it', async ({ page }) => {
  const h = new ShellHarness(page, 'web');
  await h.install();
  h.serviceEntries = () => [
    {
      name: 'chat',
      label: 'Chat',
      route: '/chat',
      connected: true,
      ui: true,
      version: '1.0.0',
      display: 'nav',
      notification_path: '/notifications/subscribe',
      notification_sounds: { default: '/ui/sounds/chime.wav', urgent: '/ui/sounds/chime.wav' },
    },
    { name: 'flow', label: 'Flow', route: '/flow', connected: true, ui: false, display: 'nav', notification_path: '/n' },
  ];
  let wavFetches = 0;
  await page.route(
    (url) => url.pathname === `/forts/${FORT}/api/chat/ui/sounds/chime.wav`,
    (route) => {
      wavFetches += 1;
      return route.fulfill({ body: CHIME, contentType: 'audio/wav' });
    },
  );

  await page.goto(CHAT_PATH);
  await h.waitForShell();

  expect(
    await page.evaluate(() => {
      const b = (window as { __WORKFORT_SOUNDS__?: { handlesBackground: boolean } }).__WORKFORT_SOUNDS__;
      return b ? { frozen: Object.isFrozen(b), handlesBackground: b.handlesBackground } : null;
    }),
  ).toEqual({ frozen: true, handlesBackground: true });

  await openNotificationsTab(page);
  const chat = page.locator('void-segmented-control[aria-label="Chat notification sound"]');
  const flow = page.locator('void-segmented-control[aria-label="Flow notification sound"]');
  await expect(chat).toHaveAttribute('value', 'app');
  await expect(flow).toHaveAttribute('value', 'system');

  const dir = process.env.SCREENSHOT_DIR;
  if (dir) {
    await setScheme(page, 'dark');
    await page.screenshot({ path: `${dir}/settings-notifications-dark.png` });
    await setScheme(page, 'light');
    await page.screenshot({ path: `${dir}/settings-notifications-light.png` });
  }

  // Preview fetches and validates the app's sound.
  await page.getByRole('button', { name: 'Preview Chat sound' }).click();
  await expect.poll(() => wavFetches).toBe(1);

  await chat.locator('void-segmented-control-item[value="muted"]').click();
  await expect
    .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('wf-notification-sounds') ?? '{}')))
    .toEqual({ chat: 'muted' });
  await chat.locator('void-segmented-control-item[value="app"]').click();
  await expect
    .poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('wf-notification-sounds') ?? '{}')))
    .toEqual({});
});

test('Settings and the per-app mute bridge follow each other', async ({ page }) => {
  const h = new ShellHarness(page, 'web');
  await h.install();
  h.serviceEntries = () => [
    {
      name: 'chat',
      label: 'Chat',
      route: '/chat',
      connected: true,
      ui: true,
      version: '1.0.0',
      display: 'nav',
      notification_path: '/notifications/subscribe',
      notification_sounds: { default: '/ui/sounds/chime.wav' },
    },
    { name: 'flow', label: 'Flow', route: '/flow', connected: true, ui: false, display: 'nav', notification_path: '/n' },
  ];
  await page.goto(CHAT_PATH);
  await h.waitForShell();

  const follow = () =>
    page.evaluate(() => {
      const w = window as any;
      w.__muteCalls = [];
      for (const app of ['sharkfin', 'flow']) {
        w.__WORKFORT_SOUNDS__.onMutedChange(app, (muted: boolean) => w.__muteCalls.push([app, muted]));
      }
    });
  const calls = () => page.evaluate(() => (window as any).__muteCalls);
  const isMuted = (app: string) => page.evaluate((a) => (window as any).__WORKFORT_SOUNDS__.isMuted(a), app);
  const setMuted = (muted: boolean) =>
    page.evaluate((m) => (window as any).__WORKFORT_SOUNDS__.setMuted('sharkfin', m), muted);
  const globalMute = () => page.evaluate(() => !!(window as any).__WORKFORT_NOTIFICATIONS_MUTED__);

  await follow();
  await openNotificationsTab(page);
  const chat = page.locator('void-segmented-control[aria-label="Chat notification sound"]');
  const flow = page.locator('void-segmented-control[aria-label="Flow notification sound"]');

  // Settings -> bridge.
  await chat.locator('void-segmented-control-item[value="system"]').click();
  await expect(chat).toHaveAttribute('value', 'system');
  expect(await calls()).toEqual([]);
  await chat.locator('void-segmented-control-item[value="muted"]').click();
  await expect.poll(calls).toEqual([['sharkfin', true]]);
  expect(await isMuted('sharkfin')).toBe(true);

  // Bridge -> Settings, restoring the mode from before the mute.
  await setMuted(false);
  await expect(chat).toHaveAttribute('value', 'system');
  await setMuted(true);
  await expect(chat).toHaveAttribute('value', 'muted');
  expect(await calls()).toEqual([['sharkfin', true], ['sharkfin', false], ['sharkfin', true]]);

  // Only that app is muted.
  await expect(flow).toHaveAttribute('value', 'system');
  expect(await isMuted('flow')).toBe(false);
  expect(await globalMute()).toBe(false);

  // The mute and the mode it replaced survive a reload.
  await page.reload();
  await h.waitForShell();
  expect(await isMuted('sharkfin')).toBe(true);
  await setMuted(false);
  await openNotificationsTab(page);
  await expect(chat).toHaveAttribute('value', 'system');
  await expect(flow).toHaveAttribute('value', 'system');
});
