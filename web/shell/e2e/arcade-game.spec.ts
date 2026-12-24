// SPDX-License-Identifier: Apache-2.0
/**
 * A game's page in a real browser, against mock Combine and Flow with 1,200
 * builds. Set `ARCADE_SHOTS=<dir>` to save review screenshots.
 */
import { expect, test, type Page } from '@playwright/test';
import { WebBundleChannelKind } from '@workfort/proto';
import { APP, BUILDS, GAME, MockFort } from '../src/lib/arcade-game.fixture';

const SHOTS = process.env.ARCADE_SHOTS;
const URL_PATH = `/forts/home/arcade/${APP.projectId}/${APP.appId}`;
const FIRST_LOAD = { timeout: 30_000 };
const short = (s: string) => s.slice(0, 10);

async function stub(page: Page, theme: 'dark' | 'light'): Promise<MockFort> {
  const fort = new MockFort();
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), theme);
  await page.routeWebSocket(/\/ws\/shell$/, () => {});
  await page.route((u) => u.pathname === '/api/forts', (r) => r.fulfill({ json: [{ name: 'home', local: true }] }));
  await page.route((u) => u.pathname === '/api/notifications', (r) => r.fulfill({ json: { notifications: [], unread: 0 } }));
  await page.route(
    (u) => u.pathname.startsWith('/forts/home/api/'),
    (route) => {
      const url = new URL(route.request().url());
      const path = url.pathname.slice('/forts/home/api'.length);
      if (path === '/services') {
        return route.fulfill({
          json: {
            fort: 'home',
            services: [
              { name: 'flow', label: 'Flow', route: '/flow', connected: true, ui: true, display: 'nav' },
              { name: 'combine', label: 'Combine', route: '/combine', connected: true, ui: true, display: 'nav', capabilities: ['workfort.combine.v1.web-bundle'] },
            ],
            conflicts: [],
          },
        });
      }
      if (path === '/session') return route.fulfill({ json: { authenticated: true, role: 'user' } });
      if (path === '/theme') return route.fulfill({ status: 204 });
      if (path === '/apps/launch') return route.fulfill({ status: 409, json: { code: 'build_not_available' } });
      if (path.includes('/covers/')) {
        const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#3949ab"/><circle cx="320" cy="180" r="90" fill="#fff6"/></svg>';
        return route.fulfill({ body: svg, contentType: 'image/svg+xml' });
      }
      const method = route.request().method();
      const a = fort.answer(method, url.href, method === 'POST' ? route.request().postDataJSON() : undefined);
      return a ? route.fulfill({ status: a.status, json: a.body }) : route.fulfill({ status: 404, body: 'not stubbed' });
    },
  );
  return fort;
}

const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};
const noSidewaysScroll = (page: Page) =>
  page.evaluate(() => {
    const el = document.querySelector('.arcade')!;
    return el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= window.innerWidth;
  });

for (const [name, theme, viewport] of [
  ['desktop-dark', 'dark', { width: 1280, height: 860 }],
  ['desktop-light', 'light', { width: 1280, height: 860 }],
  ['phone-dark', 'dark', { width: 390, height: 844 }],
] as const) {
  test(`${name}: builds, test play, a stale approval and who can play`, async ({ page }) => {
    const fort = await stub(page, theme);
    await page.setViewportSize(viewport);
    // From the list, by the game's title.
    await page.goto('/forts/home/arcade');
    await page.locator('[data-game] [data-action="open"]').first().click(FIRST_LOAD);
    await expect(page).toHaveURL(new RegExp(`${URL_PATH}$`));
    await expect(page.locator('[data-build]')).toHaveCount(25);
    await expect(page.locator('[data-release]')).toHaveCount(2);
    expect(await noSidewaysScroll(page)).toBe(true);
    const play = (await page.locator('.arcade-game__header [data-action="play"]').boundingBox())!;
    const legend = (await page.locator('.arcade-game__header .arcade__controls').boundingBox())!;
    expect(legend.x).toBeCloseTo(play.x, 0);
    expect(legend.y).toBeGreaterThan(play.y);
    await shot(page, `${name}-game`);

    await page.locator('[data-build]').nth(4).scrollIntoViewIfNeeded();
    await shot(page, `${name}-builds`);

    await page.getByRole('button', { name: `Play build ${short(BUILDS[2].sourceSha)}` }).click();
    await expect(page.locator('[data-builds] [data-play-error]')).toContainText("Test play isn't available on this fort yet");
    await page.locator('[data-builds] [data-play-error]').scrollIntoViewIfNeeded();
    await shot(page, `${name}-test-play`);

    const dialog = page.locator('[data-approve-dialog]');
    const confirm = dialog.locator('[data-action="approve"]');
    await page.locator('[data-release="wi_promote"] [data-action="release"]').click();
    await expect(dialog.locator('[data-compare="now"]')).toContainText(short(BUILDS[4].sourceSha));
    await expect(dialog.locator('[data-compare="next"]')).toContainText(short(BUILDS[0].sourceSha));
    await shot(page, `${name}-confirm`);
    fort.release('live', BUILDS[3]);
    await confirm.click();
    await expect(dialog.locator('[data-changes]')).toContainText(short(BUILDS[3].sourceSha));
    expect(fort.live.live.build).toBe(BUILDS[3]);
    await shot(page, `${name}-stale`);
    await confirm.click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('.arcade-game__done')).toContainText(`Build ${short(BUILDS[0].sourceSha)} is now live`);
    await shot(page, `${name}-promoted`);

    await page.locator('[data-builds] nav [data-action="next"]').click();
    await expect(page.locator('[data-build]').first()).toHaveAttribute('data-build', BUILDS[25].jobId);

    const who = page.locator('[data-visibility="live"]');
    await who.getByRole('radio', { name: 'Everyone signed in' }).check();
    expect(fort.visibility.live).toBeUndefined();
    await who.locator('[data-action="save-visibility"]').click();
    await expect(who.getByRole('status')).toHaveText('Saved');
    expect(fort.visibility.live).toBe('signed_in');
    await who.scrollIntoViewIfNeeded();
    expect(await noSidewaysScroll(page)).toBe(true);
    await shot(page, `${name}-who-can-play`);
  });
}

test('says plainly that some approvals were not checked', async ({ page }) => {
  const fort = await stub(page, 'dark');
  fort.moreReleases = 1000;
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(URL_PATH);
  await expect(page.locator('[data-unchecked]')).toContainText("may be missing here: 902 items in Flow weren't checked", FIRST_LOAD);
  await shot(page, 'desktop-dark-not-all-checked');
});

test('a player sees the game and no builds', async ({ page }) => {
  const fort = await stub(page, 'dark');
  fort.mayBuild = false;
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.goto(URL_PATH);
  await expect(page.getByRole('heading', { name: GAME.launch!.title })).toBeVisible(FIRST_LOAD);
  await expect.poll(() => fort.requests.some((r) => r.includes('/builds/'))).toBe(true);
  await shot(page, 'desktop-dark-player');
  await expect(page.locator('[data-builds]')).toHaveCount(0);
});

for (const theme of ['dark', 'light'] as const) {
  test(`desktop-${theme}: a channel that became a test channel stays team-only`, async ({ page }) => {
    const fort = await stub(page, theme);
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.goto(URL_PATH);
    const who = page.locator('[data-visibility]');
    await who.getByRole('radio', { name: 'Everyone signed in' }).check(FIRST_LOAD);
    fort.kinds.live = WebBundleChannelKind.TEST;
    await who.locator('[data-action="save-visibility"]').click();
    const told = page.locator('[data-test-channel]');
    await expect(told).toContainText('Nothing was saved: live is a test channel');
    await expect(who).toHaveCount(0);
    expect(fort.visibility).toEqual({});
    await told.scrollIntoViewIfNeeded();
    await shot(page, `desktop-${theme}-test-channel`);
  });
}

for (const [name, kinds, shown] of [
  ['a release channel', { live: WebBundleChannelKind.RELEASE }, 1],
  ['a test channel', { live: WebBundleChannelKind.TEST }, 0],
  ['a Combine that sends no kind', {}, 0],
] as const) {
  test(`who can play is ${shown ? 'offered' : 'hidden'} for ${name}`, async ({ page }) => {
    const fort = await stub(page, 'dark');
    fort.kinds = { ...kinds };
    const asked = page.waitForResponse((r) => r.url().includes('/visibility/'), FIRST_LOAD);
    await page.goto(URL_PATH);
    await asked;
    await expect(page.locator('[data-build]')).toHaveCount(25);
    await page.waitForTimeout(200);
    await expect(page.locator('[data-visibility]')).toHaveCount(shown);
  });
}
