// SPDX-License-Identifier: Apache-2.0
/**
 * On a slow connection the shell says what it is loading, after a while that it
 * is still at it, and offers a reload. Set `LOADING_SHOTS=<dir>` to save review
 * screenshots.
 */
import { expect, test, type Page, type Route } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';

const SHOTS = process.env.LOADING_SHOTS;
const SLOW = 'Still loading. This can take a moment on a slow connection.';

const view = (page: Page) => page.locator('[data-loading-view]');
const reload = (page: Page) => view(page).getByRole('button', { name: 'Reload' });

test.use({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });

/** Holds every answer for `path` back until `release()`. */
async function hold(page: Page, path: string): Promise<{ asked: () => number; release: () => Promise<void> }> {
  let held: Route[] = [];
  let asked = 0;
  let open = false;
  await page.route((url) => url.pathname === path, (route) => {
    asked += 1;
    if (open) return route.fallback();
    held.push(route);
  });
  return {
    asked: () => asked,
    release: async () => {
      open = true;
      const waiting = held;
      held = [];
      // Those of a page that was reloaded meanwhile are gone.
      await Promise.all(waiting.map((route) => route.fallback().catch(() => {})));
    },
  };
}

async function shot(page: Page, name: string, project: string): Promise<void> {
  if (!SHOTS) return;
  await expect(view(page)).toHaveCSS('opacity', '1');
  await page.screenshot({ path: `${SHOTS}/${project}/${name}.png` });
}

test('a slow app is named while it loads, then says that it is slow, and gives way to the app', async ({ page }, info) => {
  const shell = new ShellHarness(page, 'web');
  await shell.install();
  const script = await hold(page, `/forts/${FORT}/api/chat/ui/remoteEntry.js`);
  await page.goto(CHAT_PATH);
  await shell.waitForShell();

  await expect(view(page).getByRole('status')).toHaveText('Loading Chat…');
  await expect(view(page).locator('void-spinner')).toBeVisible();
  await expect(reload(page)).toHaveCount(0);
  const rows = await view(page).locator('.loading-view__rows').boundingBox();
  await shot(page, 'app-loading', info.project.name);

  await page.clock.fastForward(5_000);
  await expect(view(page).getByRole('status')).toContainText(SLOW);
  await expect(reload(page)).toBeVisible();
  // Nothing moves when the notice comes.
  expect(await view(page).locator('.loading-view__rows').boundingBox()).toEqual(rows);
  await shot(page, 'app-loading-slow', info.project.name);

  await script.release();
  await expect(page.locator('.synthetic-remote')).toBeVisible();
  await expect(view(page)).toHaveCount(0);
  await expect(page.getByText(SLOW)).toHaveCount(0);
});

test('Reload asks for a slow app again', async ({ page }) => {
  const shell = new ShellHarness(page, 'web');
  await shell.install();
  const script = await hold(page, `/forts/${FORT}/api/chat/ui/remoteEntry.js`);
  await page.goto(CHAT_PATH);
  await expect(view(page).getByRole('status')).toHaveText('Loading Chat…');
  await expect.poll(script.asked).toBe(1);
  await page.clock.fastForward(5_000);
  await Promise.all([page.waitForEvent('load'), reload(page).click()]);
  await expect.poll(script.asked).toBe(2);
  await script.release();
  await expect(page.locator('.synthetic-remote')).toBeVisible();
});

test('the list of forts and a fort say that they are loading too', async ({ page }, info) => {
  await new ShellHarness(page, 'web').install();
  const forts = await hold(page, '/api/forts');
  const session = await hold(page, `/forts/${FORT}/api/session`);
  const services = await hold(page, `/forts/${FORT}/api/services`);
  await page.goto('/');
  await expect(view(page).getByRole('status')).toHaveText('Loading your forts…');
  await page.clock.fastForward(5_000);
  await expect(reload(page)).toBeVisible();
  await shot(page, 'forts-loading-slow', info.project.name);

  await forts.release();
  await expect(view(page).getByRole('status')).toHaveText(`Loading ${FORT}…`);
  await expect(reload(page)).toHaveCount(0);
  await shot(page, 'fort-loading', info.project.name);
  await page.clock.fastForward(5_000);
  await expect(reload(page)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Menu', exact: true })).toBeVisible();
  await expect(page.locator('a[data-cloud-account-deletion]')).toHaveCount(0);
  await shot(page, 'fort-loading-slow', info.project.name);
  await session.release();
  await services.release();
  await expect(page.locator('.synthetic-remote')).toBeVisible();
});

test('on a phone the notice and its button fit', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await new ShellHarness(page, 'web').install();
  await hold(page, `/forts/${FORT}/api/chat/ui/remoteEntry.js`);
  await page.goto(CHAT_PATH);
  await expect(view(page).getByRole('status')).toHaveText('Loading Chat…');
  const rows = await view(page).locator('.loading-view__rows').boundingBox();
  await page.clock.fastForward(5_000);
  await expect(reload(page)).toBeInViewport({ ratio: 1 });
  expect(await view(page).locator('.loading-view__rows').boundingBox()).toEqual(rows);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await shot(page, 'app-loading-slow-phone', info.project.name);
});
