// SPDX-License-Identifier: Apache-2.0
/**
 * The App Store and Service Status use the whole width of the window, and
 * Service Status shows how many hosted services run as a progress bar.
 *
 * Set `SCREENSHOT_DIR` to also save both pages at 1440×900 in dark Aurora.
 */
import { expect, test, type Page } from '@playwright/test';
import { FORT, ShellHarness } from './harness';

const APPS = ['Chat', 'Flow', 'Hive', 'Nexus'].map((label) => ({
  name: label.toLowerCase(), label, route: `/${label.toLowerCase()}`, connected: label !== 'Nexus', ui: true, display: 'nav',
}));
const HOSTED = Array.from({ length: 12 }, (_, i) => ({
  name: `rt_${i}`, label: `Service ${i}`, route: `/rt_${i}`, connected: i % 4 !== 0, ui: true, display: 'nav', project_id: 'prj_1',
}));
const CATALOG = [
  ['Beacon', 'operations', 'Uptime checks for fort services'],
  ['Ledger', 'productivity', 'Shared team budgets'],
  ['Notes', 'productivity', 'Notes your whole team can edit'],
  ['Atlas', 'operations', 'Maps of your network'],
  ['Relay', 'operations', 'Webhooks between your apps'],
  ['Gallery', 'media', 'Photo albums for your team'],
].map(([label, category, tagline]) => ({
  id: label.toLowerCase(), name: label.toLowerCase(), label, version: '1.0.0', tagline, description: tagline, category,
  author: { name: 'Example Org', url: 'https://example.org' }, license: 'Apache-2.0',
  container: { image: `ghcr.io/example-org/${label.toLowerCase()}:1.0.0`, platforms: ['linux/amd64'], port: 8080, volumes: [], env: [] },
}));

async function open(page: Page, path: 'apps' | 'status', width: number, hosted: unknown[] = HOSTED) {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(() => localStorage.setItem('wf-theme', 'dark'));
  const h = new ShellHarness(page, 'web');
  await h.install();
  h.serviceEntries = () => [...APPS, ...hosted];
  await page.route('https://docs.workfort.dev/catalog.json', (r) => r.fulfill({
    json: { schema_version: 1, updated_at: '2026-12-18T06:20:00Z', apps: CATALOG }, headers: { 'access-control-allow-origin': '*' },
  }));
  await page.goto(`/forts/${FORT}/${path}`);
  await h.waitForShell();
}

async function shot(page: Page, name: string) {
  const dir = process.env.SCREENSHOT_DIR;
  if (!dir) return;
  await page.waitForTimeout(400); // let transitions settle
  await page.screenshot({ path: `${dir}/${name}.png` });
}

for (const [name, path, selector, ready] of [
  ['App Store', 'apps', '.app-store', '[data-catalog-app]'],
  ['Service Status', 'status', '.service-status', '.service-status__table tbody tr'],
] as const) {
  for (const width of [390, 1440, 2560]) {
    test(`${name} fills the window at ${width}px`, async ({ page }) => {
      await open(page, path, width);
      await expect(page.locator(ready).first()).toBeVisible();
      const box = await page.locator(selector).evaluate((el) => {
        const { left, right } = el.getBoundingClientRect();
        const main = el.closest('.shell-content')!.getBoundingClientRect();
        return { left, right, mainLeft: main.left, mainRight: main.right, overflow: el.scrollWidth - el.clientWidth };
      });
      expect([box.mainLeft, box.mainRight]).toEqual([0, width]);
      expect([box.left, box.right]).toEqual([0, width]);
      expect(box.overflow).toBe(0);
      if (width === 1440) await shot(page, `${path}-1440x900-dark`);
      if (width === 390) await shot(page, `${path}-390x900-dark`);
    });
  }
}

test('Service Status shows the running hosted services as a progress bar', async ({ page }) => {
  await open(page, 'status', 1440);
  await expect(page.locator('[data-hosted-note]')).toContainText('9 of 12 hosted services running.');
  const bar = page.getByRole('progressbar', { name: 'Hosted services running' });
  await expect(bar).toBeVisible();
  await expect(bar).toHaveAttribute('aria-valuenow', '9');
  await expect(bar).toHaveAttribute('aria-valuemax', '12');
  await page.getByRole('link', { name: 'See them by project' }).click();
  await expect(page).toHaveURL(new RegExp(`/forts/${FORT}/apps\\?hosted=$`));
});

test('Service Status has no progress bar without hosted services', async ({ page }) => {
  await open(page, 'status', 1440, []);
  await expect(page.locator('.service-status__table tbody tr')).toHaveCount(APPS.length);
  await expect(page.locator('[data-hosted-progress]')).toHaveCount(0);
});
