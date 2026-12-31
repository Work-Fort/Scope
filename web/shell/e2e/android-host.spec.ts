// SPDX-License-Identifier: Apache-2.0
/**
 * The shell in the Android app on the Go core (`docs/frontend/host-bridge.md`):
 * the phone's state is there before the shell starts, its bridge goes over the
 * host's commands, and live updates come over the shell's own stream.
 */
import { expect, test } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';

test('the shell starts on the Android host and asks it through commands', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 393, height: 851 } });
  const page = await context.newPage();
  const commands: string[] = [];
  await page.addInitScript(() => {
    (window as any).__WORKFORT_HOST__ = {
      version: 1, transport: 'loopback', platform: 'android', token: 'page-token-of-the-test', hourCycle: 'h23',
      capabilities: [
        'get_oidc_session', 'check_oidc_session', 'get_shell_preferences', 'set_shell_preferences',
        'android_state', 'android_system_bars', 'android_back_intercept', 'android_sudo_open',
      ],
    };
  });
  const shell = new ShellHarness(page, 'web');
  await shell.install();
  await page.route('**/_host/invoke', async (route) => {
    const { command } = route.request().postDataJSON();
    commands.push(command);
    if (command === 'get_shell_preferences') return route.fulfill({ json: { preferences: {} } });
    if (command === 'check_oidc_session') return route.fulfill({ json: { authenticated: true, identity: { role: 'user' } } });
    if (command === 'android_state') {
      return route.fulfill({
        json: { status: {}, notificationPreferences: {}, sudo: { open: 2, notices: 0 }, is24Hour: true, soundSources: {} },
      });
    }
    return route.fulfill({ json: null });
  });
  await page.goto(CHAT_PATH);
  // Also waits for `/ws/shell`.
  await shell.waitForShell();

  const bridge = () => page.evaluate(() => {
    const b = (window as any).WorkFortAndroid;
    return { is24Hour: b.is24HourFormat(), sudo: JSON.parse(b.getSudoSummary()) };
  });
  expect(await bridge()).toEqual({ is24Hour: true, sudo: { open: 2, notices: 0 } });
  await expect.poll(() => commands).toContain('android_system_bars');

  await page.evaluate(() => {
    // As MainActivity.kt sends it.
    window.dispatchEvent(new CustomEvent('workfort:hour-cycle', { detail: { hourCycle: 'h12', is24Hour: false } }));
  });
  await expect(page.locator('html')).toHaveAttribute('data-hour-cycle', 'h12');
  expect((await bridge()).is24Hour).toBe(false);
  await context.close();
});

test('a push disconnect that is pending has a line and a button on the status page', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 393, height: 851 } });
  const page = await context.newPage();
  const commands: string[] = [];
  const phone = (pushDisconnecting: boolean) => ({
    status: {
      isAndroid: true, running: true, connected: true, lastNotificationId: 7, lastError: null,
      notificationsGranted: true, batteryOptimizationIgnored: true, pushDisconnecting,
    },
    notificationPreferences: {}, sudo: { open: 0, notices: 0 }, is24Hour: true, soundSources: {},
  });
  await page.addInitScript(() => {
    (window as any).__WORKFORT_HOST__ = {
      version: 1, transport: 'loopback', platform: 'android', token: 'page-token-of-the-test', hourCycle: 'h23',
      capabilities: [
        'get_oidc_session', 'check_oidc_session', 'get_shell_preferences', 'set_shell_preferences',
        'android_state', 'android_system_bars', 'android_back_intercept', 'android_push_retry',
      ],
    };
  });
  const shell = new ShellHarness(page, 'web');
  await shell.install();
  await page.route('**/_host/invoke', async (route) => {
    const { command } = route.request().postDataJSON();
    commands.push(command);
    if (command === 'get_shell_preferences') return route.fulfill({ json: { preferences: {} } });
    if (command === 'check_oidc_session') return route.fulfill({ json: { authenticated: true, identity: { role: 'user' } } });
    if (command === 'android_state') return route.fulfill({ json: phone(true) });
    return route.fulfill({ json: null });
  });
  await page.goto(CHAT_PATH.replace(/^(\/forts\/[^/]+).*$/, '$1/status'));

  const banner = page.locator('[data-push-disconnecting]');
  await expect(banner).toContainText('Disconnecting push notifications is still pending. Will retry automatically.');
  await banner.scrollIntoViewIfNeeded();
  const box = (await banner.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(393);
  if (process.env.PUSH_SHOT) await page.screenshot({ path: process.env.PUSH_SHOT });
  await banner.getByText('Retry now').click();
  await expect.poll(() => commands).toContain('android_push_retry');

  await page.evaluate((detail) => window.dispatchEvent(new CustomEvent('workfort:android-state', { detail })), phone(false));
  await expect(banner).toHaveCount(0);
  await context.close();
});

// SCREENSHOT_DIR also saves each state.
for (const scheme of ['light', 'dark'] as const) {
  test(`Settings > About updates the app through Google Play (${scheme})`, async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 393, height: 851 }, colorScheme: scheme });
    const page = await context.newPage();
    const opened: unknown[] = [];
    let update: Record<string, unknown> = { supported: true, available: false, downloaded: false };
    await page.addInitScript(() => {
      (window as any).__WORKFORT_HOST__ = {
        version: 1, transport: 'loopback', platform: 'android', token: 'page-token-of-the-test', hourCycle: 'h23',
        capabilities: [
          'get_oidc_session', 'check_oidc_session', 'get_shell_preferences', 'set_shell_preferences',
          'android_state', 'android_system_bars', 'android_back_intercept',
          'android_store_update_check', 'android_store_update_open',
        ],
      };
    });
    const shell = new ShellHarness(page, 'web');
    await shell.install();
    await page.route('**/_host/invoke', async (route) => {
      const { command, args } = route.request().postDataJSON();
      if (command === 'get_shell_preferences') return route.fulfill({ json: { preferences: { 'wf-theme': scheme } } });
      if (command === 'check_oidc_session') return route.fulfill({ json: { authenticated: true, identity: { role: 'user' } } });
      if (command === 'android_state') {
        return route.fulfill({
          json: {
            status: {}, notificationPreferences: {}, sudo: { open: 0, notices: 0 }, is24Hour: true, soundSources: {},
            storeUpdatesSupported: true,
          },
        });
      }
      if (command === 'android_store_update_check') return route.fulfill({ json: update });
      if (command === 'android_store_update_open') opened.push(args);
      return route.fulfill({ json: null });
    });
    await page.goto(CHAT_PATH);
    await shell.waitForShell();
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await page.locator('void-dropdown-menu-item[value="settings"]').click();
    await page.locator('void-tabs-trigger[value="about"]').click();

    const section = page.locator('section[data-store-update]');
    const shot = async (name: string) => {
      const box = (await section.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(393);
      if (process.env.SCREENSHOT_DIR) await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/play-${name}-${scheme}.png`, animations: 'disabled' });
    };
    await expect(section).toContainText('WorkFort is up to date');
    await shot('current');
    await section.getByText('Open in Google Play').click();
    await expect.poll(() => opened).toEqual([{ listing: true }]);

    update = { supported: true, available: true, downloaded: false, availableVersionCode: 46000 };
    await section.getByText('Check for updates').click();
    await expect(section).toContainText('Update available');
    await shot('available');
    await section.getByText('Update now').click();
    await expect.poll(() => opened).toEqual([{ listing: true }, { listing: false }]);

    // As StoreUpdate.kt sends it.
    await page.evaluate((detail) => window.dispatchEvent(new CustomEvent('workfort:store-update', { detail })), { ...update, downloaded: true });
    await expect(section).toContainText('Update ready');
    await expect(section.getByText('Restart to update')).toBeVisible();
    await shot('ready');
    await context.close();
  });
}
