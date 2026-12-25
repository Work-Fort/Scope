// SPDX-License-Identifier: Apache-2.0
/**
 * Hosted services of many projects in the 9-dot menu and the App Store, on a
 * fort with 1,000 people and 400 hosted services.
 *
 * Set `SCREENSHOT_DIR` to also save the menu and the list in both colour schemes.
 */
import { expect, test, type Page, type Request } from '@playwright/test';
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
  // A few that the user can't open.
  ...(i % 5 === 3 ? {} : { route_id: `rte_${i}` }),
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
  const pylon = await stubLaunch(page);
  await page.goto(path);
  await h.waitForShell();
  return { h, scripts, pylon };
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
    await expect(notice).toContainText("This service isn't available in WorkFort yet.");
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
  await expect(notice).toContainText("This service isn't available in WorkFort yet.");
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

const DOMAIN = 'apps.example';
const LAUNCH_PAGE = `https://k7q2m9.${DOMAIN}/.well-known/workfort/app-launch/`;
const OPENABLE = { ...HOSTED_ADMIN, route_id: 'rte_1' };

/** Pylon's launches, and a stand-in for the service on its own host. */
async function stubLaunch(page: Page) {
  const pylon = { launches: [] as unknown[], opened: [] as Request[], refusal: '' };
  await page.route((u) => u.pathname === `/forts/${FORT}/api/apps/launch`, (route) => {
    pylon.launches.push(route.request().postDataJSON());
    if (pylon.refusal) return route.fulfill({ status: 404, json: { code: pylon.refusal } });
    return route.fulfill({ json: { launch_url: `${LAUNCH_PAGE}#ticket-${pylon.launches.length}`, app_domain: DOMAIN } });
  });
  await page.context().route((u) => u.hostname.endsWith(`.${DOMAIN}`), (route) => {
    pylon.opened.push(route.request());
    return route.fulfill({ contentType: 'text/html', body: '<title>Admin</title><h1>Hosted</h1>' });
  });
  return pylon;
}

for (const scheme of ['light', 'dark'] as const) {
  test(`a hosted service opens in its own tab, on a click only (${scheme})`, async ({ page, context }) => {
    await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
    // Its address, as a link on another site would open it.
    const { scripts, pylon } = await openService(page, `/forts/${FORT}/rt_1`, [CHAT, OPENABLE]);
    await context.addCookies([{ name: 'session', value: 'scope-secret', url: page.url() }]);
    const notice = page.locator('[data-hosted-notice]');
    await expect(notice).toContainText('Admin opens in a new tab');
    await shot(page, `hosted-notice-${scheme}`);
    expect(pylon.launches).toEqual([]);
    expect(context.pages()).toHaveLength(1);

    const row = page.locator('.app-launcher__row[data-service="rt_1"]');
    await page.locator('.app-launcher__trigger').click();
    await expect(row.locator('.external-link-icon')).toBeVisible();
    await shot(page, `hosted-open-${scheme}`);
    const first = page.waitForEvent('popup');
    await row.click();
    const tab = await first;
    await expect(tab).toHaveURL(`${LAUNCH_PAGE}#ticket-1`);
    expect(await tab.evaluate(() => [window.opener, document.referrer])).toEqual([null, '']);
    const headers = await pylon.opened[0].allHeaders();
    expect(headers.referer).toBeUndefined();
    expect(headers.authorization).toBeUndefined();
    expect(JSON.stringify(headers)).not.toContain('scope-secret');
    expect(pylon.launches).toEqual([{ route_id: 'rte_1' }]);

    // The button on the page is a click too, with a ticket of its own.
    const second = page.waitForEvent('popup');
    await notice.locator('void-button').click();
    await expect(await second).toHaveURL(`${LAUNCH_PAGE}#ticket-2`);

    await expect(page).toHaveURL(new RegExp('/rt_1$'));
    expect(scripts).toEqual([]);
    expect(await page.locator('iframe').count()).toBe(0);
  });
}

test('a refused launch closes the tab and says why', async ({ page, context }) => {
  const { pylon } = await openService(page, CHAT_PATH, [CHAT, OPENABLE]);
  pylon.refusal = 'no_access';
  await page.locator('.app-launcher__trigger').click();
  await page.locator('.app-launcher__row[data-service="rt_1"]').click();
  await expect(page.locator('void-toast')).toContainText("You can't open Admin.");
  await shot(page, 'hosted-open-refused');
  await expect.poll(() => context.pages().length).toBe(1);
  expect(pylon.opened).toEqual([]);
});

test('scripts without a click launch nothing', async ({ page, context }) => {
  const h = new ShellHarness(page, 'web');
  await h.install();
  h.serviceEntries = () => [CHAT, OPENABLE];
  const pylon = await stubLaunch(page);
  // Playwright's own scripts, locators too, count as a click for a few seconds.
  // So wait that out in the page, and only listen until it has answered.
  await page.addInitScript(() => {
    const press = () => {
      const button = document.querySelector('[data-hosted-notice] void-button');
      if (button && !navigator.userActivation.isActive) button.dispatchEvent(new CustomEvent('void-click'));
      else setTimeout(press, 100);
    };
    press();
  });
  const refused = page.waitForEvent('console', { predicate: (m) => m.text().includes('Could not open a hosted service'), timeout: 30_000 });
  await page.goto(`/forts/${FORT}/rt_1`);
  expect((await refused).text()).toContain('no_click');
  expect(pylon.launches).toEqual([]);
  expect(context.pages()).toHaveLength(1);
});

for (const platform of ['desktop', 'Android'] as const) {
  test(`the ${platform} app hands a hosted service to the system browser`, async ({ page, context }) => {
    const h = new ShellHarness(page, 'tauri');
    await h.install();
    h.serviceEntries = () => [CHAT, OPENABLE];
    await page.addInitScript(([url, domain, android]) => {
      const w = window as any;
      if (android) {
        w.WorkFortAndroid = {
          getServiceStatus: () => '{}', startNotificationService() {}, stopNotificationService() {}, setNotificationAuth() {},
          setSystemBarTheme() {}, setBackInterceptEnabled() {}, consumePendingCallbackUrl: () => '', consumePendingRoute: () => '',
        };
      }
      const { invoke } = w.__TAURI_INTERNALS__;
      w.__TAURI_INTERNALS__.invoke = async (cmd: string, args: any) => {
        if (cmd === 'proxy_http' && args.path.endsWith('/api/apps/launch')) {
          w.__tauriCalls.push({ cmd, args });
          return { status: 200, content_type: 'application/json', body: JSON.stringify({ launch_url: url, app_domain: domain }) };
        }
        return invoke(cmd, args);
      };
    }, [`${LAUNCH_PAGE}#ticket`, DOMAIN, platform === 'Android'] as const);
    await page.goto(CHAT_PATH);
    await h.waitForShell();
    await page.locator('.app-launcher__trigger').click();
    const row = page.locator('.app-launcher__row[data-service="rt_1"]');
    await expect(row).toHaveAttribute('aria-label', 'Admin, opens in your browser');
    await row.click();
    const calls = (cmd: string) => page.evaluate((c) => (window as any).__tauriCalls.filter((x: any) => x.cmd === c).map((x: any) => x.args), cmd);
    await expect.poll(() => calls('open_external_url')).toEqual([{ url: `${LAUNCH_PAGE}#ticket` }]);
    expect(await calls('proxy_http')).toHaveLength(1);
    expect(context.pages()).toHaveLength(1);
    await expect(page).toHaveURL(new RegExp(`${CHAT_PATH}$`));
  });
}
