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

/** Opens `path` with `entries` listed, and records every script the page asks a service for. */
async function openService(page: Page, path: string, entries: unknown[], fort?: Record<string, unknown>) {
  const h = new ShellHarness(page, 'web');
  if (fort) h.fort = fort;
  const scripts: string[] = [];
  page.on('request', (r) => {
    const { pathname } = new URL(r.url());
    if (/^\/forts\/[^/]+\/api\/[^/]+\/ui\//.test(pathname)) scripts.push(pathname);
  });
  await h.install();
  h.serviceEntries = () => entries;
  await page.goto(path);
  await h.waitForShell();
  return { h, scripts };
}

const CHAT = { ...APPS[0], from_pylon: true };
const HOSTED_ADMIN = {
  name: 'rt_1', label: 'Admin', route: '/rt_1', connected: true, ui: true, display: 'nav', from_pylon: true, project_id: 'prj_1',
};
const CHAT_ENTRY = `/forts/${FORT}/api/chat/ui/remoteEntry.js`;

for (const scheme of ['light', 'dark'] as const) {
  test(`a project-hosted UI is never loaded, and says so (${scheme})`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
    const { h, scripts } = await openService(page, CHAT_PATH, [CHAT, HOSTED_ADMIN]);
    // The fort's own app loads, so a hosted script would have been seen.
    await expect(page.locator('.mock-chat')).toBeVisible();
    expect(scripts).toEqual([CHAT_ENTRY]);

    await page.locator('.app-launcher__trigger').click();
    await page.locator('.app-launcher__row[data-service="rt_1"]').click();
    await expect(page).toHaveURL(new RegExp('/rt_1$'));
    const notice = page.locator('.shell-unavailable');
    await expect(notice).toContainText('Admin is unavailable');
    await expect(notice).toContainText("Project-hosted apps aren't available in WorkFort yet.");
    await expect(notice).not.toContainText('Scope');
    await expect(page.locator('.mock-chat')).toHaveCount(0);
    await shot(page, `hosted-refused-${scheme}`);

    // Nor after the next poll.
    const polls = h.servicePolls;
    await page.clock.fastForward(31_000);
    await expect.poll(() => h.servicePolls).toBeGreaterThan(polls);
    await expect(notice).toBeVisible();
    expect(scripts).toEqual([CHAT_ENTRY]);
  });
}

test('a project-hosted UI is not loaded from its URL either, nor from a push', async ({ page }) => {
  const { h, scripts } = await openService(page, `/forts/${FORT}/rt_1/some/page`, [CHAT, HOSTED_ADMIN]);
  const notice = page.locator('.shell-unavailable');
  await expect(notice).toContainText("Project-hosted apps aren't available in WorkFort yet.");
  h.sendShellFrame({ type: 'services_changed', data: [CHAT, { ...HOSTED_ADMIN, label: 'Pushed' }] });
  await expect(notice).toContainText('Pushed is unavailable');
  expect(scripts).toEqual([]);
});

test("a hosted service can't take over the route or name of the fort's own app", async ({ page }) => {
  const { scripts } = await openService(page, CHAT_PATH, [{ ...HOSTED_ADMIN, route: '/chat' }, { ...HOSTED_ADMIN, name: 'chat', route: '/chat' }, CHAT]);
  await expect(page.locator('.mock-chat')).toBeVisible();
  expect(scripts).toEqual([CHAT_ENTRY]);
});

test("a remote fort loads only what Pylon's list names", async ({ page }) => {
  const fort = { name: FORT, local: false, pylon: 'https://pylon.example' };
  const { from_pylon: _, ...unlisted } = CHAT;
  const { h, scripts } = await openService(page, CHAT_PATH, [unlisted], fort);
  await expect(page.locator('.shell-unavailable')).toContainText("isn't in your fort's app catalog, so WorkFort can't open it.");
  expect(scripts).toEqual([]);
  h.sendShellFrame({ type: 'services_changed', fort_wide: true, data: [CHAT] });
  await expect(page.locator('.mock-chat')).toBeVisible();
  expect(scripts).toEqual([CHAT_ENTRY]);
});
