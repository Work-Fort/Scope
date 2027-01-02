// SPDX-License-Identifier: Apache-2.0
/**
 * The 9-dot menu and the notification panel in a full fort: they fit the window,
 * and the keyboard opens and closes them.
 *
 * `PANEL_SHOTS=<dir>` saves review screenshots.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';
import { saveSettings } from './settings';

const SHOTS = process.env.PANEL_SHOTS;
const app = (name: string, label: string, icon: string, extra = {}) =>
  ({ name, label, icon, route: `/${name}`, connected: true, ui: true, from_pylon: true, display: 'nav', ...extra });
const APPS = [
  app('chat', 'Sharkfin', 'message-circle', { version: '1.0.0' }),
  app('flow', 'Flow', 'workflow'),
  app('hive', 'Hive', 'hexagon'),
  app('combine', 'Combine', 'git-branch'),
  app('nexus', 'Nexus', 'server'),
  app('uplink', 'Uplink', 'mail'),
  app('starport', 'Starport', 'rocket'),
  app('replicator', 'Replicator', 'package', { connected: false }),
];
const NOTES = [
  ['nexus', 'critical', 'Host disk almost full', 'Node 2 has 3% free space left', false],
  ['chat', 'active', '#design: Robin', 'The new app switcher is ready for a look', false],
  ['flow', 'active', 'Review requested', 'Rework the storage page', false],
  ['combine', 'passive', 'Pull request merged', 'Add a dark theme to the docs', true],
  ['starport', 'passive', 'Release published', 'Version 1.8.0 is out', true],
  ['uplink', 'passive', 'New message from Sam', 'Notes from Thursday’s call', true],
] as const;

class FullFort extends ShellHarness {
  override serviceEntries(): unknown[] {
    return APPS;
  }
}

/** For the pictures: something to read in the app behind the panel. */
const MESSAGES = [
  ['Robin', '9:12 AM', 'Good morning! The release notes are ready to read.'],
  ['Sam', '9:20 AM', 'Thanks. I moved the storage page review to this afternoon.'],
  ['Alex', '9:41 AM', 'The nightly build passed on all three hosts.'],
  ['Robin', '10:05 AM', 'Great, then we can publish 1.8.0 today.'],
  ['Sam', '10:32 AM', 'I have two small fixes for the docs theme. Both are in review.'],
  ['Alex', '11:48 AM', 'Node 2 is low on disk space. I am cleaning up old images now.'],
];
async function shoot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  await page.locator('.synthetic-remote').evaluate((e, { messages, left }) => {
    e.innerHTML = '<h2 style="margin:0 0 24px;font-size:18px"># design</h2>' + messages.map(([who, at, text]) =>
      `<div style="margin-bottom:20px"><b>${who}</b> <small style="opacity:.6">${at}</small><div>${text}</div></div>`).join('');
    (e as HTMLElement).style.cssText = `padding:24px 24px 24px ${left}`;
  }, { messages: MESSAGES, left: name.startsWith('notifications') ? 'max(24px, calc(50% - 280px))' : 'calc(50% - 60px)' });
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
}

async function start(page: Page, theme: string, critical = false): Promise<void> {
  await saveSettings(page, { 'wf-theme': theme });
  const h = new FullFort(page, 'web');
  h.fort = { name: FORT, label: 'Home', local: false };
  h.otherForts = [
    { name: 'local', label: 'Local WorkFort', local: true },
    { name: 'acme', label: 'Acme', local: false },
    { name: 'lab', label: 'Old lab', local: false },
  ];
  await h.install();
  const now = new Date();
  now.setHours(12, 0, 0, 0);
  await page.clock.setSystemTime(now);
  await page.route((u) => /^\/forts\/(local|acme)\/api\/services$/.test(u.pathname), (r) => r.fulfill({ json: { services: APPS, conflicts: [] } }));
  await page.route((u) => u.pathname.startsWith('/forts/lab/api/'), (r) => r.fulfill({ status: 502, body: 'no answer' }));
  await page.route((u) => u.pathname === '/api/notifications', (r) => {
    const list = NOTES.filter(([, urgency]) => critical || urgency !== 'critical').map(([service, urgency, title, body, read], i) => ({
      id: 100 - i, service, urgency, title, body, read, route: `/${service}`,
      created_at: new Date(now.getTime() - i * 17 * 60_000).toISOString(),
    }));
    return r.fulfill({ json: { notifications: list, unread: list.filter((n) => !n.read).length, critical: critical ? list.slice(0, 1) : [] } });
  });
  await page.goto(CHAT_PATH);
  await h.waitForShell();
}

const inWindow = (page: Page, selector: string) => page.locator(selector).evaluate((e) => {
  const r = e.getBoundingClientRect();
  return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && e.scrollWidth <= e.clientWidth;
});

const SIZES = { '1440': { width: 1440, height: 900 }, '390': { width: 390, height: 760 } };
for (const [size, viewport] of Object.entries(SIZES)) {
  for (const theme of ['dark', 'light']) {
    test(`the 9-dot menu has the open fort and roomy apps, and fits (${size}, ${theme})`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await start(page, theme);
      await page.locator('.app-launcher__trigger').click();
      await expect(page.locator('.app-launcher__tile')).toHaveCount(APPS.length);
      await expect(page.locator('.app-launcher [data-action="forts"]')).toContainText('Home');
      await expect(page.locator('.app-launcher')).not.toContainText('Acme');
      const tile = (await page.locator('.app-launcher__tile').first().boundingBox())!;
      expect(Math.min(tile.width, tile.height)).toBeGreaterThanOrEqual(96);
      await expect.poll(() => inWindow(page, '.app-launcher')).toBe(true);
      await expect(page.locator('[data-action="status"]')).toBeInViewport({ ratio: 1 });
      await shoot(page, `switcher-${size}-${theme}`);
      await page.locator('.app-launcher [data-action="forts"]').click();
      await expect(page.locator('[data-fort="acme"]')).toContainText('Connected');
      await expect(page.locator('[data-fort="lab"]')).toContainText("Can't connect");
      await expect.poll(() => inWindow(page, '.app-launcher')).toBe(true);
      await shoot(page, `forts-${size}-${theme}`);
      await page.keyboard.press('Escape');
      await expect(page.locator('.app-launcher')).toBeHidden();
      await page.locator('.app-launcher__trigger').focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('.app-launcher')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('.app-launcher')).toBeHidden();
    });

    test(`the notification panel lists, dismisses and marks read, and fits (${size}, ${theme})`, async ({ page }) => {
      await page.setViewportSize(viewport);
      // On a phone the alert covers the bell until it is handled.
      const critical = size !== '390';
      await start(page, theme, critical);
      await page.locator('.notification-bell').click();
      const unread = page.locator('.notification-item--unread');
      await expect(unread).toHaveCount(critical ? 3 : 2);
      await expect.poll(() => inWindow(page, '.notification-dropdown')).toBe(true);
      // All of its 75px but a fraction of one: WebKit clips the panel at a whole pixel.
      await expect(page.locator('.notification-controls')).toBeInViewport({ ratio: 0.987 });
      await shoot(page, `notifications-${size}-${theme}`);
      await page.locator('.notification-item', { hasText: '#design' }).getByRole('button', { name: 'Dismiss' }).click();
      await expect(unread).toHaveCount(critical ? 2 : 1);
      await page.locator('[data-action="mark-all-read"]').click();
      await expect(unread).toHaveCount(critical ? 1 : 0);
      await expect(page.locator('.notification-dropdown')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('.notification-dropdown')).toBeHidden();
    });
  }
}
