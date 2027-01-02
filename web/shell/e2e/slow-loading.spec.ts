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

/** Where Chat's shapes are. */
const places = (page: Page) =>
  page.locator('.chat-shapes :is(.chat-shapes__header, .chat-shapes__message, .chat-shapes__composer)').evaluateAll((all) =>
    all.map((el) => { const { x, y, width, height } = el.getBoundingClientRect(); return [x, y, width, height]; }));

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

  await expect(view(page).getByRole('status')).toHaveText('Loading Chat');
  await expect(view(page).locator('void-spinner')).toHaveCount(0);
  await expect(page.locator('[data-chat-sidebar-shapes]')).toBeVisible();
  await expect(reload(page)).toHaveCount(0);
  const shapes = await places(page);
  await shot(page, 'app-loading', info.project.name);

  await page.clock.fastForward(5_000);
  await expect(view(page).getByRole('status')).toContainText(SLOW);
  await expect(reload(page)).toBeVisible();
  // Nothing moves when the notice comes.
  expect(await places(page)).toEqual(shapes);
  await shot(page, 'app-loading-slow', info.project.name);

  await script.release();
  await expect(page.locator('.synthetic-remote')).toBeVisible();
  await expect(view(page)).toHaveCount(0);
  await expect(page.locator('[data-chat-sidebar-shapes]')).toHaveCount(0);
  await expect(page.getByText(SLOW)).toHaveCount(0);
});

test('Reload asks for a slow app again', async ({ page }) => {
  const shell = new ShellHarness(page, 'web');
  await shell.install();
  const script = await hold(page, `/forts/${FORT}/api/chat/ui/remoteEntry.js`);
  await page.goto(CHAT_PATH);
  await expect(view(page).getByRole('status')).toHaveText('Loading Chat');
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
  await expect(view(page).getByRole('status')).toHaveText('Loading your forts');
  await page.clock.fastForward(5_000);
  await expect(reload(page)).toBeVisible();
  await shot(page, 'forts-loading-slow', info.project.name);

  await forts.release();
  await expect(view(page).getByRole('status')).toHaveText(`Loading ${FORT}`);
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
  await expect(view(page).getByRole('status')).toHaveText('Loading Chat');
  const shapes = await places(page);
  await page.clock.fastForward(5_000);
  await expect(reload(page)).toBeInViewport({ ratio: 1 });
  expect((await reload(page).boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await places(page)).toEqual(shapes);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await shot(page, 'app-loading-slow-phone', info.project.name);
});

test("Chat's shapes never leave an empty page, and its sidebar takes the place of theirs", async ({ page }) => {
  const shell = new ShellHarness(page, 'web');
  await shell.install();
  await page.addInitScript(() => {
    (globalThis as any).__syntheticRemoteSidebar = true;
    // What each painted frame has in the page and in the sidebar, from the first shapes on.
    const frames: string[] = ((globalThis as any).__frames = []);
    const look = () => {
      const main = document.querySelector('.chat-shapes, .synthetic-remote');
      const side = document.querySelector('[data-chat-sidebar-shapes], .synthetic-remote-sidebar');
      const width = document.querySelector('.shell-sidebar')?.getBoundingClientRect().width;
      if (main || frames.length) frames.push(`${main?.className} | ${side?.className} | ${width}`);
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  });
  const script = await hold(page, `/forts/${FORT}/api/chat/ui/remoteEntry.js`);
  await page.goto(CHAT_PATH);
  await expect(page.locator('[data-chat-sidebar-shapes]')).toBeVisible();
  await script.release();
  await expect(page.locator('.synthetic-remote-sidebar')).toBeVisible();
  await page.clock.runFor(200);
  const frames = await page.evaluate(() => [...new Set((globalThis as any).__frames as string[])]);
  // The first frame can come before the sidebar's shapes.
  expect(frames.filter((f) => !f.includes('chat-shapes | undefined'))).toEqual([
    'chat-shapes | chat-shapes-sidebar | 240',
    'synthetic-remote | synthetic-remote-sidebar | 240',
  ]);
});

test("Chat's shapes don't pulse for people who turned motion off", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await new ShellHarness(page, 'web').install();
  await hold(page, `/forts/${FORT}/api/chat/ui/remoteEntry.js`);
  await page.goto(CHAT_PATH);
  await expect(page.locator('.chat-shapes__message').first()).toBeVisible();
  const pulsing = () => page.locator('.chat-shapes').evaluate((el) => el.getAnimations({ subtree: true }).length);
  expect(await pulsing()).toBe(0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await expect.poll(pulsing).toBeGreaterThan(0);
});

for (const [theme, background] of [['dark', 'rgb(0, 0, 0)'], ['light', 'rgb(255, 255, 255)']]) {
  test(`a page starts with the ${theme} background, then the full top bar, icon and name at once`, async ({ page }) => {
    await page.addInitScript((t) => {
      localStorage.setItem('wf-theme', t);
      // What each painted frame shows of the first screen, and how clearly.
      const frames: string[] = ((globalThis as any).__frames = []);
      const look = () => {
        const shown = ['.fort-bar', 'void-nav-bar', '.loading-view__icon', '.loading-view__label'].filter((s) => document.querySelector(s));
        const view = document.querySelector('[data-loading-view]');
        if (shown.length) frames.push(`${shown.join(' ')} ${view && getComputedStyle(view).opacity}`);
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    }, theme);
    await new ShellHarness(page, 'web').install();
    const script = await hold(page, '/src/index.tsx');
    await hold(page, `/forts/${FORT}/api/session`);
    await page.goto(CHAT_PATH, { waitUntil: 'commit' });
    await expect.poll(script.asked).toBe(1);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)).toBe(background);

    await script.release();
    await expect(view(page).getByRole('status')).toHaveText(`Loading ${FORT}`);
    await page.clock.runFor(400);
    expect(await page.evaluate(() => [...new Set((globalThis as any).__frames as string[])])).toEqual([
      'void-nav-bar .loading-view__icon .loading-view__label 1',
    ]);
  });
}

for (const [size, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]] as const) {
  test(`the top bar of a fort that loads is the one of the loaded shell (${size})`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const shell = new ShellHarness(page, 'web');
    await shell.install();
    await page.addInitScript(() => {
      (globalThis as any).__syntheticRemoteSidebar = true;
    });
    const session = await hold(page, `/forts/${FORT}/api/session`);
    await page.goto(CHAT_PATH);
    await expect(view(page).getByRole('status')).toHaveText(`Loading ${FORT}`);
    const bar = page.locator('void-nav-bar');
    /** What the bar shows, and where. */
    const look = () => bar.evaluate((el) =>
      [el, ...el.querySelectorAll('.shell-sidebar-toggle, .app-launcher__trigger, .shell-nav__brand, .notification-bell, void-button[aria-label="Menu"]')]
        .map((e) => {
          const { x, y, width, height } = e.getBoundingClientRect();
          return [e.className, e.matches('.shell-nav__brand') ? e.textContent : '', x, y, width, height];
        }));
    const loading = await look();
    expect(loading).toHaveLength(6);
    await bar.evaluate((el) => void ((globalThis as any).__bar = el));
    await shot(page, `fort-loading-${size}`, info.project.name);

    await session.release();
    await shell.waitForShell();
    await expect(page.locator('.synthetic-remote')).toBeVisible();
    expect(await look()).toEqual(loading);
    expect(await bar.evaluate((el) => el === (globalThis as any).__bar)).toBe(true);
  });

  test(`a fort that doesn't answer says so, and the top bar leads to another one (${size})`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const shell = new ShellHarness(page, 'web');
    shell.otherForts = [{ name: 'acme', label: 'Acme', local: false }];
    await shell.install();
    const services = await hold(page, `/forts/${FORT}/api/services`);
    await page.goto(CHAT_PATH);
    await expect(view(page).getByRole('status')).toHaveText(`Loading ${FORT}`);

    // Only what works without a session.
    await page.getByRole('button', { name: 'Menu', exact: true }).click();
    await expect(page.getByRole('menuitem')).toHaveText(['Settings…', 'About…']);
    await page.keyboard.press('Escape');

    await page.clock.runFor(10_000);
    const down = page.locator('[data-fort-down]');
    await expect(down).toContainText(`Can't connect to ${FORT}`);
    await expect(view(page)).toHaveCount(0);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${info.project.name}/fort-down-${size}.png` });
    const asked = services.asked();
    await down.getByRole('button', { name: 'Try again' }).click();
    await expect.poll(services.asked).toBeGreaterThan(asked);
    await expect(view(page)).toBeVisible();

    await page.locator('.app-launcher__trigger').click();
    await expect(page.locator('.app-launcher__header, .app-launcher__footer')).toHaveCount(0);
    await page.clock.runFor(500);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${info.project.name}/fort-loading-menu-${size}.png` });
    await page.locator('.app-launcher [data-action="forts"]').click();
    await page.clock.runFor(500);
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/${info.project.name}/fort-loading-forts-${size}.png` });
    await page.locator('.fort-list__row[data-fort="acme"] .fort-list__open').click();
    await page.waitForURL(/\/forts\/acme/);
  });
}

test('on a phone the sidebar button is there from the start, also when the fort opens where it was left', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await new ShellHarness(page, 'web').install();
  await page.addInitScript((fort) => {
    localStorage.setItem('wf-last-location-v1', JSON.stringify({ version: 1, lastFort: fort, perFort: { [fort]: '/chat?channel=A' } }));
  }, FORT);
  await hold(page, `/forts/${FORT}/api/session`);
  await page.goto(`/forts/${FORT}`);
  await expect(view(page).getByRole('status')).toHaveText(`Loading ${FORT}`);
  await expect(page.locator('.shell-sidebar-toggle')).toBeVisible();
  await page.goto(`/forts/${FORT}/status`);
  await expect(view(page).getByRole('status')).toHaveText(`Loading ${FORT}`);
  await expect(page.locator('.shell-sidebar-toggle')).toHaveCount(0);
});
