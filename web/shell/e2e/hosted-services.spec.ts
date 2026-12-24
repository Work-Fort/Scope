// SPDX-License-Identifier: Apache-2.0
/**
 * Hosted services of many projects in the 9-dot menu and the App Store, on a
 * fort with 1,000 people and 400 hosted services.
 *
 * Set `SCREENSHOT_DIR` to also save the menu and the list in both colour schemes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';

const AREAS = ['Billing', 'Catalog', 'Checkout', 'Docs', 'Events', 'Identity', 'Ledger', 'Maps', 'Reports', 'Search'];
const KINDS = ['Admin', 'Dashboard', 'Metrics', 'Preview', 'Queue'];
const project = (i: number) => ({ id: `prj_${String(i).padStart(4, '0')}`, name: `${AREAS[i % 10]} ${['API', 'Web', 'Jobs', 'Data'][Math.floor(i / 10) % 4]} ${1 + Math.floor(i / 40)}` });
const APPS = ['chat', 'flow', 'hive', 'nexus'].map((name) => ({
  name, label: name[0].toUpperCase() + name.slice(1), route: `/${name}`, connected: true, ui: true, display: 'nav',
}));
const HOSTED = Array.from({ length: 400 }, (_, i) => ({
  name: `rt_${i}`, label: KINDS[i % 5], route: `/rt_${i}`, connected: i % 9 !== 4, ui: true, display: 'nav',
  project_id: project(Math.floor(i / 5)).id,
}));

async function open(page: Page) {
  const h = new ShellHarness(page, 'web');
  await h.install();
  h.serviceEntries = () => [...APPS, ...HOSTED];
  await page.route('**/api/hive/v1/directory/teams', (route) => route.fulfill({ json: {
    etag: '1',
    teams: [{
      id: 'tm_1', slug: 'all', display_name: 'All', sharkfin_handle: null,
      members: Array.from({ length: 1000 }, (_, i) => ({ kind: i % 2 ? 'agent' : 'user', principal: `p${i}`, username: `u${i}` })),
      projects: Array.from({ length: 80 }, (_, i) => project(i)),
    }],
  } }));
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  return h;
}

const shot = async (page: Page, name: string) => {
  const dir = process.env.SCREENSHOT_DIR;
  if (!dir) return;
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${dir}/${name}.png` });
};

for (const scheme of ['light', 'dark'] as const) {
  test(`find a hosted service by project (${scheme})`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
    await open(page);
    await page.locator('.app-launcher__trigger').click();
    const menu = page.locator('.app-launcher');
    await expect(menu.locator('.app-launcher__project-name').first()).toHaveText('Billing API 1');
    await expect(menu.locator('.app-launcher__row')).toHaveCount(6);
    // Everything fits: nothing in the menu scrolls or falls off the page.
    const box = (await menu.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(page.viewportSize()!.height);
    await shot(page, `hosted-menu-${scheme}`);

    await menu.getByRole('searchbox').fill('ledger web queue');
    await expect(menu.locator('.app-launcher__project-name')).toHaveText(['Ledger Web 1', 'Ledger Web 2']);
    await shot(page, `hosted-menu-search-${scheme}`);

    await menu.getByRole('searchbox').fill('ledger');
    await menu.locator('[data-action="hosted-all"]').click();
    await expect(page).toHaveURL(new RegExp(`/forts/${FORT}/apps\\?hosted=ledger$`));
    await expect(page.locator('[data-hosted-count]')).toHaveText('40 of 400 services');
    await expect(page.locator('[data-hosted]')).toHaveCount(20);
    await shot(page, `hosted-list-${scheme}`);
  });
}

test('a fort-wide push keeps the hosted services', async ({ page }) => {
  const h = await open(page);
  h.sendShellFrame({ type: 'services_changed', fort_wide: true, data: APPS.slice(0, 2) });
  await page.locator('.app-launcher__trigger').click();
  await expect(page.locator('.app-launcher__tile')).toHaveCount(2);
  await expect(page.locator('.app-launcher__row')).toHaveCount(6);
});
