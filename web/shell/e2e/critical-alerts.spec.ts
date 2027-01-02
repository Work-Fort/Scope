// SPDX-License-Identifier: Apache-2.0
/**
 * Critical notifications: a sticky in-app alert until each is opened or
 * dismissed, repeats at the interval set in Settings → Notifications, and the
 * settings themselves (on Android also the camera light).
 *
 * Set `SCREENSHOT_DIR` to also save the settings and the alert in both themes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness, type Mode } from './harness';

const alerts = (page: Page) => page.locator('[data-critical-alert]');
const repeatInput = (page: Page) => page.locator('[data-critical-settings] void-number-input');
const prefs = (page: Page) =>
  page.evaluate(() => JSON.parse(localStorage.getItem('wf-notification-prefs') ?? '{}'));
const calls = (page: Page, cmd: string) =>
  page.evaluate((c) => (window as any).__host.calls.filter((x: any) => x.cmd === c).map((x: any) => x.args), cmd);

async function openShell(page: Page, mode: Mode, scheme: 'light' | 'dark' = 'dark'): Promise<ShellHarness> {
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
  const h = new ShellHarness(page, mode);
  await h.install();
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  return h;
}

async function openSettings(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByText('Settings…').click();
  await page.locator('void-tabs-trigger[value="notifications"]').click();
  await expect(page.locator('[data-critical-settings]')).toBeVisible();
}

/** The parts of Android's bridge the shell needs at start. */
function installAndroidMock(): void {
  const w = window as any;
  w.__androidPrefs = {};
  w.__androidDismissed = [];
  w.WorkFortAndroid = {
    getServiceStatus: () => '{}',
    startNotificationService() {},
    setNotificationAuth() {},
    stopNotificationService() {},
    setSystemBarTheme() {},
    consumePendingCallbackUrl: () => '',
    getNotificationPreferences: () => JSON.stringify(w.__androidPrefs),
    setNotificationPreferences: (json: string) => {
      w.__androidPrefs = JSON.parse(json);
      return json;
    },
    dismissCriticalNotification: (service: string, id: string) => w.__androidDismissed.push([service, id]),
  };
}

test('an alert stays until it is dismissed, also after the bell was opened', async ({ page }) => {
  const h = await openShell(page, 'web');
  await h.sendCritical('#human-needed: infrastructure', 'Approval link expires in 15 minutes');
  await expect(alerts(page)).toHaveCount(1);
  await expect(alerts(page)).toContainText('Approval link expires');

  // Opening the bell reads nothing, and "Mark all read" isn't for a critical one.
  await page.locator('.notification-bell').click();
  await expect(page.locator('.notification-dropdown')).toBeVisible();
  await expect(page.locator('[data-action="mark-all-read"]')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(alerts(page)).toHaveCount(1);
  await expect(page.locator('.notification-badge')).toHaveText('1');

  await page.reload();
  await h.waitForShell();
  await expect(alerts(page)).toHaveCount(1);

  await alerts(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect(alerts(page)).toHaveCount(0);
  await expect(page.locator('.notification-badge')).toHaveCount(0);
});

test('Open goes to the message and ends the alert; more alerts wait their turn', async ({ page }) => {
  const h = await openShell(page, 'web');
  for (const n of [1, 2, 3, 4]) await h.sendCritical(`alert ${n}`, 'x');
  await expect(alerts(page)).toHaveCount(2);
  await expect(alerts(page).first()).toContainText('alert 4');
  await expect(page.locator('.critical-alert__more')).toHaveText('2 more critical notifications');

  await alerts(page).first().getByRole('button', { name: 'Open' }).click();
  await h.waitForRemote('A');
  await expect(alerts(page).first()).toContainText('alert 3');
  await expect(page.locator('.critical-alert__more')).toHaveText('1 more critical notification');
});

const MARKDOWN =
  'infrastructure: **Two certificate approvals** for the new `Sentinel (Devices)` agents. Each link works _once_ and ' +
  'expires at **04:33 UTC**, in about 13 minutes. Open [the approval page](https://example.com/approve) on any device, ' +
  'check the name of the agent and the host, and approve both of them before the links expire.';

for (const [name, width] of [['desktop', 1280], ['phone', 390]] as const) {
  test(`an alert on a ${name} has real buttons and at most three lines of plain text`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const h = await openShell(page, 'web');
    await h.sendCritical('Mention in #human-needed', MARKDOWN, { minutesAgo: 2 });
    const text = alerts(page).locator('.critical-alert__text');
    await expect(text).toContainText('infrastructure: Two certificate approvals for the new Sentinel (Devices) agents.');
    await expect(text).not.toContainText(/[*`_\]]/);
    await expect(alerts(page).locator('time')).toHaveText('2 min');
    expect(await alerts(page).locator('time').evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(12);
    const lines = await text.evaluate((el) => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight));
    expect(Math.round(lines)).toBe(3);

    const box = async (button: string) => (await alerts(page).getByRole('button', { name: button }).boundingBox())!;
    const [card, dismiss, open] = [(await alerts(page).boundingBox())!, await box('Dismiss'), await box('Open')];
    expect(dismiss.height).toBeGreaterThan(30);
    expect(open.y).toBe(dismiss.y);
    expect(open.x).toBeGreaterThan(dismiss.x + dismiss.width);
    expect(open.x + open.width).toBeLessThan(card.x + card.width);
    // At the end of the card; on a phone each has half of the row.
    if (name === 'phone') expect(Math.abs(open.width - dismiss.width)).toBeLessThan(2);
    else expect(dismiss.x).toBeGreaterThan(card.x + card.width / 2 - 20);
  });
}

test('an alert with nothing to open has only Dismiss', async ({ page }) => {
  const h = await openShell(page, 'web');
  await h.sendCritical('Backup failed', 'The disk for backups is full.', { opens: false });
  await expect(alerts(page).getByRole('button')).toHaveText(['Dismiss']);
  await alerts(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect(alerts(page)).toHaveCount(0);
});

test('the desktop app repeats the toast until the notification is read elsewhere', async ({ page }) => {
  const h = await openShell(page, 'desktop');
  await openSettings(page);
  await expect(repeatInput(page)).toHaveJSProperty('value', 90);
  await repeatInput(page).getByRole('button').first().click();
  await expect(repeatInput(page)).toHaveJSProperty('value', 60);
  await page.keyboard.press('Escape');

  const id = await h.sendCritical('#human-needed', 'now');
  const toasts = () => calls(page, 'show_desktop_notification');
  await expect.poll(async () => (await toasts()).length).toBe(1);
  expect((await toasts())[0]).toMatchObject({ criticalId: id, route: '/forts/home/chat?channel=A&seq=7' });

  await page.clock.runFor(61_000);
  await expect.poll(async () => (await toasts()).length).toBe(2);

  h.markReadElsewhere(id);
  h.sendShellFrame({ type: 'notifications_read', data: { read_ids: [id] } });
  await expect(alerts(page)).toHaveCount(0);
  await expect.poll(() => calls(page, 'close_critical_notifications')).toEqual([{ ids: [id], noneLeft: true }]);
  await page.clock.runFor(200_000);
  expect(await toasts()).toHaveLength(2);
});

test('closing the desktop toast dismisses the alert', async ({ page }) => {
  const h = await openShell(page, 'desktop');
  const id = await h.sendCritical('#human-needed', 'now');
  await expect(alerts(page)).toHaveCount(1);
  await page.evaluate((i) => (window as any).__host.emit('workfort://critical-handled', i), id);
  await expect(alerts(page)).toHaveCount(0);
  // It stays gone when the list is loaded again.
  await expect.poll(() => h.isReadOnServer(id)).toBe(true);
  await page.reload();
  await h.waitForShell();
  await expect(alerts(page)).toHaveCount(0);
});

test('Settings → Notifications: mute bypass and the repeat interval in steps of 30', async ({ page }) => {
  await openShell(page, 'web');
  await openSettings(page);
  const bypass = page.locator('void-switch[aria-label="Allow critical alerts while muted"]');
  await expect(bypass).toHaveJSProperty('checked', false);
  await bypass.click();
  await expect.poll(() => prefs(page)).toMatchObject({ criticalWhileMuted: true });

  const minus = repeatInput(page).getByRole('button').first();
  const plus = repeatInput(page).getByRole('button').last();
  await plus.click();
  await expect.poll(() => prefs(page)).toMatchObject({ criticalRepeatSeconds: 120 });
  for (let i = 0; i < 4; i++) await minus.click();
  await expect.poll(() => prefs(page)).toMatchObject({ criticalRepeatSeconds: 0 });
  await expect(page.getByText('Off: a critical alert sounds once.')).toBeVisible();

  // A typed value goes to the nearest step.
  const field = repeatInput(page).locator('input');
  await field.fill('100');
  await field.press('Enter');
  await expect.poll(() => prefs(page)).toMatchObject({ criticalRepeatSeconds: 90 });
  await expect(repeatInput(page)).toHaveJSProperty('value', 90);

  await expect(page.locator('void-switch[aria-label^="Flash the camera light"]')).toHaveCount(0);
});

test('Android: the camera light setting, and dismissed alerts reach the service', async ({ page }) => {
  await page.addInitScript(installAndroidMock);
  const h = await openShell(page, 'desktop');
  await openSettings(page);
  await page.locator('void-switch[aria-label^="Flash the camera light"]').click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__androidPrefs))
    .toMatchObject({ criticalFlash: true, criticalWhileMuted: false, criticalRepeatSeconds: 90 });
  await page.keyboard.press('Escape');

  const id = await h.sendCritical('#human-needed', 'now');
  await alerts(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__androidDismissed))
    .toEqual([['chat', String(id + 5000)]]);
  // The service repeats on Android, not the shell.
  expect(await calls(page, 'show_desktop_notification')).toEqual([]);
});

for (const scheme of ['dark', 'light'] as const) {
  test(`screenshots (${scheme})`, async ({ page }) => {
    const dir = process.env.SCREENSHOT_DIR;
    test.skip(!dir, 'SCREENSHOT_DIR is not set');
    await page.addInitScript(installAndroidMock);
    const h = await openShell(page, 'desktop', scheme);
    await openSettings(page);
    await page.locator('void-switch[aria-label="Allow critical alerts while muted"]').click();
    await page.screenshot({ path: `${dir}/critical-settings-${scheme}.png` });
    await page.keyboard.press('Escape');
    // Gone, not still fading out behind the alert.
    await expect(page.locator('[data-critical-settings]')).toBeHidden();
    await page.waitForTimeout(500);
    for (const n of [1, 2]) await h.sendCritical(`alert ${n}`, 'x');
    const last = await h.sendCritical('Backup failed', 'The disk for backups is full.', { opens: false, minutesAgo: 5 });
    await h.sendCritical('Mention in #human-needed', MARKDOWN, { minutesAgo: 2 });
    await expect(alerts(page)).toHaveCount(2);
    await expect(page.locator(`[data-critical-alert="${last}"] .critical-alert__more`)).toBeVisible();
    for (const [name, width] of [['desktop', 1280], ['phone', 390]] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${dir}/critical-alert-${name}-${scheme}.png` });
    }
  });
}

test('a Google Play build offers direct notifications, and warns while they are on', async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 915 });
  await page.addInitScript(installAndroidMock);
  await page.addInitScript(() => {
    (window as any).WorkFortAndroid.getServiceStatus = () => JSON.stringify({ isAndroid: true, pushAvailable: true });
  });
  await openShell(page, 'web', 'light');
  await openSettings(page);
  const row = page.locator('[data-direct-notifications]');
  const warning = page.locator('[data-direct-notifications-warning]');
  await row.scrollIntoViewIfNeeded();
  await expect(warning).toHaveCount(0);

  await row.locator('void-switch').click();
  await expect(warning).toBeVisible();
  expect(await page.evaluate(() => (window as any).__androidPrefs.directNotifications)).toBe(true);
  // Directly below its row.
  const [above, below] = [(await row.boundingBox())!, (await warning.boundingBox())!];
  expect(below.y).toBeGreaterThanOrEqual(above.y + above.height - 1);
  if (process.env.SCREENSHOT_DIR) {
    await warning.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/direct-notifications.png` });
  }

  await row.locator('void-switch').click();
  await expect(warning).toHaveCount(0);
});
