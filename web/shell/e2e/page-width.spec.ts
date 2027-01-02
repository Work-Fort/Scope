// SPDX-License-Identifier: Apache-2.0
/**
 * Service Status uses the whole width of the window, with the page edges of
 * `void-page`, and only draws attention to what needs it. Muting and quiet
 * hours are in Settings > Notifications, not on this page.
 *
 * Set `SCREENSHOT_DIR` to also save both at 1440×900 in dark Aurora.
 */
import { expect, test, type Page } from '@playwright/test';
import { FORT, ShellHarness } from './harness';

type Entry = { name: string; label: string; base_url: string; connected: boolean; ui: boolean; [key: string]: unknown };
const app = (label: string, more: Partial<Entry> = {}): Entry => {
  const name = label.toLowerCase();
  return { name, label, route: `/${name}`, base_url: `https://${name}.example.com`, connected: true, ui: true, display: 'nav', ...more };
};
const SECURE = [app('Sharkfin'), app('Flow'), app('Hive'), app('Combine'), app('Pylon', { ui: false })];
const MIXED = [...SECURE, app('Nexus', { base_url: 'http://nexus.example.com:8080', connected: false }), app('Allot', { base_url: 'http://allot.example.com:8080' })];
const HOSTED = Array.from({ length: 12 }, (_, i) => app(`Service${i}`, { connected: i % 4 !== 0, project_id: 'prj_1' }));

const row = (page: Page, label: string) => page.locator('.service-status__table tbody tr').filter({ hasText: label });
const warning = (page: Page) => page.locator('[data-unencrypted-services]');
const prefs = (page: Page) => page.evaluate(() => JSON.parse(localStorage.getItem('wf-notification-prefs') ?? '{}'));

async function open(page: Page, entries: Entry[], width = 1440) {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(() => localStorage.setItem('wf-theme', 'dark'));
  const h = new ShellHarness(page, 'web');
  await h.install();
  h.serviceEntries = () => entries;
  await page.goto(`/forts/${FORT}/status`);
  await h.waitForShell();
  await expect(page.locator('.service-status__table tbody tr').first()).toBeVisible();
}

async function shot(page: Page, name: string) {
  const dir = process.env.SCREENSHOT_DIR;
  if (!dir) return;
  await page.waitForTimeout(400); // let transitions settle
  await page.screenshot({ path: `${dir}/${name}.png` });
}

/** The colour of the dot in front of a state's word, and of the theme's `token`. */
const colours = (page: Page, label: string, word: string, token: string) =>
  row(page, label).locator('void-state', { hasText: word }).evaluate((el, t) => {
    const probe = document.body.appendChild(document.createElement('i'));
    probe.style.color = `var(${t})`;
    const want = getComputedStyle(probe).color;
    probe.remove();
    return { dot: getComputedStyle(el, '::before').backgroundColor, want };
  }, token);

for (const width of [390, 1440, 2560]) {
  test(`Service Status fills the window at ${width}px, inside void-page's edges`, async ({ page }) => {
    await open(page, [...MIXED, ...HOSTED], width);
    const box = await page.locator('.service-status > void-page[width="full"]').evaluate((el) => {
      const { left, right } = el.getBoundingClientRect();
      const { paddingLeft, paddingRight } = getComputedStyle(el);
      const table = el.querySelector('table')!.parentElement!.getBoundingClientRect();
      const area = el.parentElement!;
      const outer = area.getBoundingClientRect();
      return {
        area: [outer.left, outer.right], room: area.clientWidth, left, right, edges: [parseFloat(paddingLeft), parseFloat(paddingRight)], table: [table.left, table.right],
        overflow: el.scrollWidth - el.clientWidth,
      };
    });
    expect(box.area).toEqual([0, width]);
    // The page is taller than the window: where a scrollbar takes up room (WebKit), the page fills the rest.
    expect(width - box.room).toBeLessThanOrEqual(8);
    expect([box.left, box.right]).toEqual([0, box.room]);
    expect(box.edges[0]).toBeGreaterThanOrEqual(width < 640 ? 12 : 32);
    // Layout rounds to 1/64 px.
    expect(box.table[0]).toBeCloseTo(box.edges[0], 1);
    expect(box.table[1]).toBeCloseTo(box.room - box.edges[1], 1);
    expect(box.overflow).toBe(0);
    if (width !== 2560) await shot(page, `status-${width}x900-dark`);
  });
}

test('Service Status writes the protocol as plain text and warns once above the table', async ({ page }) => {
  await open(page, MIXED);
  await expect(row(page, 'Nexus').locator('[data-protocol]')).toHaveText('HTTP');
  await expect(row(page, 'Flow').locator('[data-protocol]')).toHaveText('HTTPS');
  await expect(page.locator('[data-protocol] *')).toHaveCount(0);
  await expect(warning(page)).toHaveCount(1);
  await expect(warning(page)).toContainText('Services marked HTTP are connected without encryption.');
  const [above, table] = [await warning(page).boundingBox(), await page.locator('.service-status__table').boundingBox()];
  expect(above!.y + above!.height).toBeLessThanOrEqual(table!.y);
});

test('Service Status has no HTTP warning when every service is on HTTPS or on this device', async ({ page }) => {
  await open(page, [...SECURE, app('Nexus', { base_url: 'http://127.0.0.1:8080' })]);
  await expect(row(page, 'Nexus').locator('[data-protocol]')).toHaveText('HTTP');
  await expect(warning(page)).toHaveCount(0);
});

test('Service Status shows Disconnected in red, and a service without a UI in grey', async ({ page }) => {
  await open(page, MIXED);
  const off = await colours(page, 'Nexus', 'Disconnected', '--void-color-error');
  expect(off.dot).toBe(off.want);
  const on = await colours(page, 'Flow', 'Connected', '--void-color-success');
  expect(on.dot).toBe(on.want);
  expect(on.dot).not.toBe(off.dot);
  await expect(row(page, 'Pylon').locator('void-state', { hasText: 'No UI' })).toHaveAttribute('color', 'default');
});

test('Service Status counts the hosted services in one plain line, without a progress bar', async ({ page }) => {
  await open(page, [...SECURE, ...HOSTED]);
  await expect(page.locator('[data-hosted-note]')).toHaveText('9 of 12 hosted services running. See them by project');
  await expect(page.locator('.service-status void-progress')).toHaveCount(0);
  await page.getByRole('link', { name: 'See them by project' }).click();
  await expect(page).toHaveURL(new RegExp(`/forts/${FORT}/apps\\?hosted=$`));
});

test('Mute and quiet hours are in Settings > Notifications, not on Service Status', async ({ page }) => {
  await open(page, SECURE);
  await expect(page.locator('.service-status void-switch')).toHaveCount(0);

  await page.getByRole('button', { name: 'Menu' }).click();
  await page.getByText('Settings…').click();
  await page.locator('void-tabs-trigger[value="notifications"]').click();
  const settings = page.locator('[data-schedule-settings]');
  await expect(settings.locator('void-input')).toHaveCount(0);
  await settings.getByRole('switch', { name: 'Quiet hours' }).click();
  await settings.getByLabel('From').and(page.locator('input')).fill('21:30');
  await settings.getByLabel('To').and(page.locator('input')).fill('06:15');
  await page.keyboard.press('Tab');
  await expect.poll(() => prefs(page)).toMatchObject({ muted: false, quietHoursEnabled: true, quietStart: '21:30', quietEnd: '06:15' });
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await shot(page, 'settings-notifications-1440x900-dark');

  await settings.getByRole('switch', { name: 'Mute all notifications' }).click();
  await expect.poll(() => prefs(page)).toMatchObject({ muted: true, quietHoursEnabled: true });
  // The bell has the same switches, and follows.
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Notifications (muted)' }).click();
  await expect(page.locator('.notification-dropdown void-switch').first()).toHaveJSProperty('checked', true);
});
