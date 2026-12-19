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
  await expect(page.locator('void-tabs-content[value="notifications"] void-rows')).toBeVisible();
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
