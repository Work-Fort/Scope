// SPDX-License-Identifier: Apache-2.0
/**
 * Arcade in a real browser against a mock Combine with 1,200 games. Set
 * `ARCADE_SHOTS=<dir>` to save review screenshots.
 */
import { expect, test, type Page, type Request } from '@playwright/test';
import { answerPromoted, GAMES } from '../src/lib/arcade.fixture';

const SHOTS = process.env.ARCADE_SHOTS;
const FORT = 'home';
const BASE = `/forts/${FORT}/api/combine/api/v1/bundles`;
const CAPABILITY = 'workfort.combine.v1.web-bundle';
const PNG_COLORS = ['#7c4dff', '#00897b', '#ef6c00', '#3949ab', '#c2185b', '#558b2f'];

const coverGone = (n: number) => n % 11 === 5;

interface Mock {
  lists: Record<string, any>[];
  covers: string[];
  hive: number;
}

async function stub(page: Page, theme: 'dark' | 'light', capabilities = [CAPABILITY]): Promise<Mock> {
  const mock: Mock = { lists: [], covers: [], hive: 0 };
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), theme);
  // Real PNG covers, drawn by the browser.
  const pngs = await page.evaluate((colors) => {
    return colors.map((color, i) => {
      const c = Object.assign(document.createElement('canvas'), { width: 640, height: 360 });
      const g = c.getContext('2d')!;
      g.fillStyle = color;
      g.fillRect(0, 0, 640, 360);
      g.fillStyle = 'rgba(255,255,255,.35)';
      for (let n = 0; n < 5; n++) {
        g.beginPath();
        g.arc(80 + n * 120, 180 + 90 * Math.sin(n + i), 30 + 12 * ((n + i) % 4), 0, 7);
        g.fill();
      }
      return c.toDataURL('image/png').split(',')[1];
    });
  }, PNG_COLORS);
  await page.routeWebSocket(/\/ws\/shell$/, () => {});
  await page.route((u) => u.pathname === '/api/forts', (r) => r.fulfill({ json: [{ name: FORT, local: true }] }));
  await page.route((u) => u.pathname === '/api/notifications', (r) => r.fulfill({ json: { notifications: [], unread: 0 } }));
  await page.route(
    (u) => u.pathname.startsWith(`/forts/${FORT}/api/`),
    (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === `/forts/${FORT}/api/services`) {
        return route.fulfill({
          json: {
            fort: FORT,
            services: [
              { name: 'chat', label: 'Chat', route: '/chat', connected: true, ui: true, display: 'nav' },
              { name: 'combine', label: 'Combine', route: '/combine', connected: true, ui: true, display: 'nav', capabilities },
            ],
            conflicts: [],
          },
        });
      }
      if (path === `/forts/${FORT}/api/session`) return route.fulfill({ json: { authenticated: true, role: 'user' } });
      if (path === `/forts/${FORT}/api/theme`) return route.fulfill({ status: 204 });
      if (path === `${BASE}/promoted` && route.request().method() === 'POST') {
        const body = route.request().postDataJSON();
        mock.lists.push(body);
        const a = answerPromoted(body);
        return route.fulfill({ status: a.status, json: a.body });
      }
      if (path.startsWith(`${BASE}/covers/`)) {
        mock.covers.push(path);
        const [projectId, appId, digest] = path.slice(`${BASE}/covers/`.length).split('/');
        const n = Number(digest);
        const known = GAMES.some(
          ({ promotion: p }) => p!.projectId === projectId && p!.appId === appId && p!.digest === digest,
        );
        // Not a promoted build, or one whose cover file is gone.
        if (!known || coverGone(n)) return route.fulfill({ status: 404 });
        return route.fulfill({ body: Buffer.from(pngs[(n + Math.floor(n / 120)) % pngs.length], 'base64'), contentType: 'image/png' });
      }
      if (path.startsWith(`/forts/${FORT}/api/hive/v1/`) && /teams|projects/.test(path)) mock.hive += 1;
      return route.fulfill({ status: 404, body: 'not stubbed' });
    },
  );
  return mock;
}

const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

const noSidewaysScroll = (page: Page) =>
  page.evaluate(() => {
    const el = document.querySelector('.arcade')!;
    return el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= window.innerWidth;
  });

for (const theme of ['dark', 'light'] as const) {
  test(`${theme}: launcher tile, search, team filter and paging`, async ({ page }) => {
    const mock = await stub(page, theme);
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto(`/forts/${FORT}/status`);
    await page.getByRole('button', { name: 'Open app launcher' }).click();
    const tile = page.locator('[data-page="arcade"]');
    await expect(tile).toBeVisible();
    await shot(page, `desktop-${theme}-launcher`);
    await tile.click();
    await expect(page).toHaveURL(new RegExp(`/forts/${FORT}/arcade$`));

    const cards = page.locator('[data-game]');
    await expect(cards).toHaveCount(24);
    await expect(cards.first().locator('h3')).toHaveText(GAMES[0].launch!.title);
    await expect.poll(() => page.locator('.arcade__cover img').first().evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(640);
    // A cover Combine answers with 404 becomes the placeholder.
    const gone = GAMES.slice(0, 24).find((g) => g.launch!.cover && coverGone(Number(g.promotion!.digest)))!;
    const goneCard = page.locator(`[data-game="${gone.promotion!.appId}"]`);
    await goneCard.scrollIntoViewIfNeeded();
    await expect(goneCard.locator('[data-cover-placeholder]')).toBeVisible();
    expect(mock.covers.some((c) => c.includes(`/${gone.promotion!.appId}/`))).toBe(true);
    await page.locator('.arcade').evaluate((e) => (e.scrollTop = 0));
    expect(await noSidewaysScroll(page)).toBe(true);
    await shot(page, `desktop-${theme}-arcade`);

    await page.locator('[data-action="next"]').click();
    await expect(page.locator('.arcade__pager')).toContainText('Page 2');
    await expect(cards.first().locator('h3')).toHaveText(GAMES[24].launch!.title);
    await expect.poll(() => page.locator('.arcade').evaluate((e) => e.scrollTop)).toBe(0);

    await page.getByRole('searchbox', { name: 'Search by game or team' }).pressSequentially('moose', { delay: 20 });
    await expect(page).toHaveURL(/\?q=moose$/);
    await expect(cards.first()).toContainText('Moose Games');
    // Typing sends one search, not one per key.
    expect(mock.lists.filter((b) => b.title_query)).toHaveLength(1);

    await cards.first().locator('[data-action="team"]').click();
    await expect(page.locator('[data-arcade-team]')).toContainText('Team: Moose Games');
    expect(mock.lists.at(-1)).toMatchObject({ all_projects: true, title_query: 'moose', team_ids: [expect.any(String)] });
    await shot(page, `desktop-${theme}-team`);
    await page.locator('[data-arcade-team]').getByRole('button').click();
    await expect(page.locator('[data-arcade-team]')).toHaveCount(0);
    await expect(page).toHaveURL(/\?q=moose$/);
    expect(mock.hive).toBe(0);
  });
}

// The dev server compiles the app on the first load.
const FIRST_LOAD = { timeout: 30_000 };

test('phone: one column without sideways scrolling', async ({ page }) => {
  await stub(page, 'dark');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/forts/${FORT}/arcade`);
  await expect(page.locator('[data-game]')).toHaveCount(24, FIRST_LOAD);
  expect(await noSidewaysScroll(page)).toBe(true);
  await shot(page, 'phone-dark-arcade');
  await page.locator('.arcade__pager').scrollIntoViewIfNeeded();
  await shot(page, 'phone-dark-pager');
  await page.getByRole('searchbox').fill('no such game');
  await expect(page.locator('[data-arcade-empty]')).toContainText('No games match');
  await shot(page, 'phone-dark-empty');
});

test('a cold start restores the page, but not on a fort without games', async ({ page }) => {
  const mock = await stub(page, 'dark');
  await page.goto(`/forts/${FORT}/arcade?q=harbor`);
  await expect(page.locator('[data-game]').first()).toContainText('Harbor', FIRST_LOAD);
  await page.goto('/');
  await expect(page).toHaveURL(new RegExp(`/forts/${FORT}/arcade\\?q=harbor$`));
  await expect(page.locator('[data-game]').first()).toContainText('Harbor');
  expect(mock.lists.at(-1)).toMatchObject({ title_query: 'harbor' });

  await stub(page, 'dark', []);
  await page.goto('/');
  await expect(page).toHaveURL(new RegExp(`/forts/${FORT}/chat$`));
});

test('loading, error and no-access states', async ({ page }) => {
  await stub(page, 'dark');
  await page.setViewportSize({ width: 1280, height: 860 });
  let status = 0;
  let release = () => {};
  await page.route(
    (u) => u.pathname === `${BASE}/promoted`,
    async (route) => {
      if (status === 0) await new Promise<void>((r) => (release = r));
      if (status === 200) return route.fallback();
      return route.fulfill({ status, json: { code: 'unavailable', message: 'Combine is restarting. Try again in a minute.' } });
    },
  );
  await page.goto(`/forts/${FORT}/arcade`);
  await expect(page.locator('[data-arcade-loading]')).toBeVisible(FIRST_LOAD);
  await shot(page, 'desktop-dark-loading');

  status = 503;
  release();
  await expect(page.locator('[data-arcade-error]')).toContainText('Combine is restarting');
  await shot(page, 'desktop-dark-error');

  status = 403;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('[data-arcade-no-access]')).toBeVisible();
  await shot(page, 'desktop-dark-no-access');

  status = 200;
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('[data-game]')).toHaveCount(24);
});

const DOMAIN = 'martianmoose.games';
const LAUNCH_PAGE = `https://k7q2m9.${DOMAIN}/.well-known/workfort/app-launch/`;

/** A mock Pylon: launches games, and serves the launch page on the game's own host. */
async function stubPylon(page: Page) {
  const pylon = {
    launches: [] as Record<string, any>[],
    opened: [] as Request[],
    /** Answers instead of a ticket. */
    refusal: null as { status: number; code: string } | null,
    /** Launch URL to answer with instead of the right one. */
    url: '',
    delay: 0,
  };
  await page.route(
    (u) => u.pathname === `/forts/${FORT}/api/apps/launch`,
    async (route) => {
      pylon.launches.push(route.request().postDataJSON());
      await new Promise((r) => setTimeout(r, pylon.delay));
      if (pylon.refusal) return route.fulfill({ status: pylon.refusal.status, json: { code: pylon.refusal.code } });
      const url = pylon.url || `${LAUNCH_PAGE}#ticket-${pylon.launches.length}`;
      return route.fulfill({ json: { launch_url: url, app_domain: DOMAIN } });
    },
  );
  // The context, not the page: this one is for the game's own tab.
  await page.context().route(
    (u) => !['localhost', '127.0.0.1'].includes(u.hostname) && u.protocol.startsWith('http'),
    (route) => {
      if (route.request().isNavigationRequest()) pylon.opened.push(route.request());
      return route.fulfill({ contentType: 'text/html', body: '<title>Launch page</title><h1>Game</h1>' });
    },
  );
  return pylon;
}

test('Play opens the game once in its own tab, with the ticket and nothing of Scope', async ({ page, context }) => {
  await stub(page, 'dark');
  const pylon = await stubPylon(page);
  // Longer than a click counts as one in WebKit, so a late window.open would be blocked.
  pylon.delay = 6_000;
  const logs: string[] = [];
  page.on('console', (m) => logs.push(m.text()));
  await page.goto(`/forts/${FORT}/arcade`);
  await context.addCookies([{ name: 'session', value: 'scope-secret', url: page.url() }]);
  const card = page.locator('[data-game]').first();
  await expect(card).toContainText('Saves are kept separately for each build.', FIRST_LOAD);

  const opening = page.waitForEvent('popup');
  await card.getByRole('button', { name: `Play ${GAMES[0].launch!.title}` }).click();
  const game = await opening;
  await expect(game.locator('body')).toContainText(`Starting ${GAMES[0].launch!.title}`);
  await shot(page, 'desktop-dark-starting');
  await expect(game).toHaveURL(`${LAUNCH_PAGE}#ticket-1`, { timeout: 15_000 });
  expect(await game.evaluate(() => [window.opener, document.referrer])).toEqual([null, '']);
  expect(pylon.opened).toHaveLength(1);
  const headers = await pylon.opened[0].allHeaders();
  expect(headers.referer).toBeUndefined();
  expect(headers.authorization).toBeUndefined();
  expect(JSON.stringify(headers)).not.toContain('scope-secret');
  const { projectId, appId, digest } = GAMES[0].promotion!;
  expect(pylon.launches).toEqual([{ project_id: projectId, app_id: appId, digest }]);

  // Playing again asks for a new ticket.
  pylon.delay = 0;
  const again = page.waitForEvent('popup');
  await card.locator('[data-action="play"]').click();
  await expect(await again).toHaveURL(`${LAUNCH_PAGE}#ticket-2`);

  // The ticket is in no log, address or store of Scope.
  const kept = await page.evaluate(() => JSON.stringify([location.href, { ...localStorage }, { ...sessionStorage }]));
  expect(kept + logs.join()).not.toContain('ticket-');
});

test('Play explains a refusal, closes the tab and works again', async ({ page, context }) => {
  await stub(page, 'dark');
  const pylon = await stubPylon(page);
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(`/forts/${FORT}/arcade`);
  const card = page.locator('[data-game]').first();
  const play = card.locator('[data-action="play"]');
  await expect(play).toBeVisible(FIRST_LOAD);
  const error = card.locator('[data-play-error]');

  for (const [status, code, text] of [
    [404, 'no_access', "You can't play this game"],
    [409, 'build_not_available', 'This build is no longer available'],
    [502, '', "Can't reach the fort's Pylon"],
    [429, 'rate_limited', 'Wait a moment'],
  ] as const) {
    pylon.refusal = { status, code };
    await play.click();
    await expect(error).toContainText(text);
    await expect.poll(() => context.pages().length).toBe(1);
    await shot(page, `desktop-dark-play-${code || 'unreachable'}`);
  }

  pylon.refusal = null;
  pylon.url = `https://k7q2m9.${DOMAIN}.evil.example/#ticket`;
  await play.click();
  await expect(error).toContainText("The game wasn't opened");
  await expect.poll(() => context.pages().length).toBe(1);
  expect(pylon.opened).toHaveLength(0);

  pylon.url = '';
  const opening = page.waitForEvent('popup');
  await play.click();
  await expect(await opening).toHaveURL(`${LAUNCH_PAGE}#ticket-6`);
  await expect(error).toHaveCount(0);
});
