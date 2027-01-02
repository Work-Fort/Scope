// SPDX-License-Identifier: Apache-2.0
/** Several forts in the apps: the list in the 9-dot menu, Settings > Forts, and pages in front of a fort. */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';
import { saveSettings } from './settings';

const OTHERS = [
  { name: 'acme', label: 'Acme', local: false, pylon: 'https://acme.example', signed_in: true, direct: true },
  { name: 'down', label: 'Old lab with a very long name that does not fit in one row', local: false, pylon: 'https://down.example', signed_in: true, direct: true },
  { name: 'out', label: 'Signed out', local: false, pylon: 'https://out.example', signed_in: false, direct: true },
];

async function start(page: Page, others: Record<string, unknown>[] = OTHERS): Promise<ShellHarness> {
  const shell = new ShellHarness(page, 'desktop');
  shell.fort = { name: FORT, label: 'Home', local: false, pylon: 'https://home.example', signed_in: true };
  shell.otherForts = others;
  await shell.install();
  await page.route((url) => url.pathname.startsWith('/forts/down/api/'), (route) => route.fulfill({ status: 502, body: 'no answer' }));
  await page.addInitScript(() => {
    const w = window as any;
    w.__WORKFORT_HOST__.capabilities.push('switch_fort', 'add_fort', 'rename_fort', 'remove_fort', 'check_fort');
    Object.assign(w.__host.commands, {
      switch_fort: () => null,
      check_fort: ({ fort }: any) => ({ reachable: fort !== 'down' }),
      add_fort: ({ url }: any) => {
        if (url === 'bad') throw 'this address has no fort';
        return { fort: 'acme' };
      },
      rename_fort: () => null,
      remove_fort: () => ({ fort: 'home' }),
    });
  });
  return shell;
}
const calls = (page: Page, cmd: string) =>
  page.evaluate((c) => (window as any).__host.calls.filter((x: any) => x.cmd === c).map((x: any) => x.args), cmd);
const openList = async (page: Page) => {
  await page.locator('.app-launcher__trigger').click();
  await page.locator('.app-launcher [data-action="forts"]').click();
};

/** Chooses an item of a fort's three-dot menu in Settings. */
const choose = async (page: Page, fort: string, item: string) => {
  await page.locator('.fort-settings').getByRole('button', { name: `More actions for ${fort}` }).click();
  await page.getByRole('menuitem', { name: item }).click();
};

const SIZES = [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 760 }]] as const;

for (const [size, viewport] of SIZES) {
  test(`lists the forts in the menu and opens one (${size})`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const shell = await start(page);
    await page.goto(CHAT_PATH);
    await shell.waitForShell();
    expect(await calls(page, 'switch_fort')).toContainEqual({ fort: FORT });
    await page.locator('.app-launcher__trigger').click();
    await expect(page.locator('.app-launcher [data-action="forts"]')).toContainText('Home');
    await page.screenshot({ path: info.outputPath(`menu-${size}.png`) });
    await page.locator('.app-launcher [data-action="forts"]').click();
    const row = (fort: string) => page.locator(`.fort-list__row[data-fort="${fort}"]`);
    await expect(row(FORT).locator('[aria-current="true"]')).toBeVisible();
    await expect(row(FORT).locator('.fort-list__check svg')).toBeVisible();
    await expect(row('acme')).toContainText('Connected');
    await expect(row('down')).toContainText("Can't connect");
    await expect(row('down').getByText('Try again')).toBeVisible();
    await expect(row('out')).toContainText('Signed out');
    await expect(page.locator('.app-launcher__grid')).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`forts-${size}.png`) });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.locator('.app-launcher__grid')).toBeVisible();

    // One that is down opens as well.
    await page.locator('.app-launcher [data-action="forts"]').click();
    await row('down').locator('.fort-list__open').click();
    await page.waitForURL(/\/forts\/down/);
    await expect(page.locator('.fort-bar')).toContainText('Old lab');
    await page.clock.runFor(6_000);
    await expect(page.locator('[data-fort-down]')).toContainText("Can't connect to Old lab");
    await page.screenshot({ path: info.outputPath(`down-${size}.png`) });
    await page.locator('.fort-bar [data-action="forts"]').click();
    await page.locator(`.fort-bar .fort-list__row[data-fort="${FORT}"] .fort-list__open`).click();
    // Where it was left.
    await page.waitForURL(new RegExp(CHAT_PATH.split('?')[0]));
  });
}

test('searches a long list, whose actions stay in view', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 600 });
  const many = Array.from({ length: 1000 }, (_, i) => ({ name: `f${i}`, label: `Fort ${i}`, local: false, pylon: `https://f${i}.example`, signed_in: true }));
  const shell = await start(page, many);
  await page.goto(CHAT_PATH);
  await shell.waitForShell();
  await openList(page);
  await expect(page.locator('[data-action="add-fort"]')).toBeInViewport({ ratio: 1 });
  await expect(page.locator('[data-action="manage-forts"]')).toBeInViewport({ ratio: 1 });
  await page.locator('.fort-list input').fill('f777.example');
  await expect(page.locator('.fort-list__row')).toHaveCount(1);
  await page.locator('[data-action="manage-forts"]').click();
  const settings = page.locator('.fort-settings');
  await expect(settings.locator('[data-fort]')).toHaveCount(50);
  await settings.getByRole('button', { name: /^Show more/ }).click();
  await expect(settings.locator('[data-fort]')).toHaveCount(100);
  await settings.locator('input[type="search"]').fill('f777.example');
  await expect(settings.locator('[data-fort]')).toHaveCount(1);
  await page.screenshot({ path: info.outputPath('settings-many.png') });
  await page.locator('void-dialog.settings').getByRole('button', { name: 'Close' }).click();
  await openList(page);
  await page.locator('.fort-list input').fill('f777.example');
  await page.screenshot({ path: info.outputPath('search.png') });
  // The search text is nothing to ask about.
  await page.locator('.fort-list__open').click();
  await page.waitForURL(/\/forts\/f777/);
});

test('adds, renames and removes in Settings', async ({ page }, info) => {
  const shell = await start(page);
  await page.goto(CHAT_PATH);
  await shell.waitForShell();
  await openList(page);
  await page.locator('[data-action="manage-forts"]').click();
  const settings = page.locator('.fort-settings');
  await expect(settings.locator('[data-fort="down"]')).toContainText("Can't connect");
  await expect(settings.locator('[data-fort="acme"] [data-void-type="caption"]')).toHaveText(['https://acme.example']);
  await expect(settings.locator('[data-fort="acme"] [data-fort-state]')).toHaveText('Connected');
  await page.screenshot({ path: info.outputPath('settings.png') });
  await page.setViewportSize({ width: 390, height: 760 });
  await page.screenshot({ path: info.outputPath('settings-phone.png') });
  await page.setViewportSize({ width: 1280, height: 720 });

  await choose(page, 'Acme', 'Rename');
  await settings.locator('[data-form="rename-fort"] input').fill('Acme Inc');
  await settings.locator('[data-form="rename-fort"]').getByRole('button', { name: 'Save' }).click();
  await expect.poll(() => calls(page, 'rename_fort')).toEqual([{ fort: 'acme', name: 'Acme Inc' }]);

  await choose(page, 'Acme', 'Remove');
  const dialog = page.locator('[data-dialog="remove-fort"]');
  await expect(dialog).toContainText('signs out of the Fort and deletes');
  expect(await calls(page, 'remove_fort')).toEqual([]);
  await page.screenshot({ path: info.outputPath('remove.png') });
  await dialog.locator('[data-action="confirm-remove"]').click();
  await expect.poll(() => calls(page, 'remove_fort')).toEqual([{ fort: 'acme' }]);

  // The menu's own entry opens the form.
  await page.locator('void-dialog.settings').getByRole('button', { name: 'Close' }).click();
  await openList(page);
  await page.locator('[data-action="add-fort"]').click();
  await settings.locator('input[name="fort_address"]').fill('bad');
  await settings.locator('[data-form="add-fort"]').getByRole('button', { name: 'Add Fort' }).click();
  await expect(settings.getByRole('alert')).toContainText('This address has no fort');
  await page.screenshot({ path: info.outputPath('add.png') });
  await settings.locator('input[name="fort_address"]').fill('acme.example');
  await settings.locator('[data-form="add-fort"]').getByRole('button', { name: 'Add Fort' }).click();
  await page.waitForURL(/\/forts\/acme/);
});

test('asks before unsent text is lost to another fort', async ({ page }, info) => {
  const shell = await start(page);
  await page.goto(CHAT_PATH);
  await shell.waitForShell();
  await page.evaluate(() => {
    const draft = document.createElement('textarea');
    draft.value = 'unsent';
    document.body.append(draft);
  });
  await openList(page);
  await page.locator('.fort-list__row[data-fort="acme"] .fort-list__open').click();
  const dialog = page.locator('[data-dialog="leave-fort"]');
  await expect(dialog).toContainText('Open Acme?');
  await page.screenshot({ path: info.outputPath('leave.png') });
  await dialog.getByRole('button', { name: 'Stay' }).click();
  expect(new URL(page.url()).pathname).toBe(CHAT_PATH);
  await openList(page);
  await page.locator('.fort-list__row[data-fort="acme"] .fort-list__open').click();
  await dialog.getByRole('button', { name: 'Open fort' }).click();
  await page.waitForURL(/\/forts\/acme/);
});

test('a notification of another fort opens there, also while the open fort is down', async ({ page }) => {
  const shell = await start(page);
  await page.addInitScript(() => {
    if (location.pathname.startsWith('/forts/down')) (window as any).__WORKFORT_HOST__.pendingRoute = '/forts/home/chat?channel=A';
  });
  await page.goto('/forts/down');
  await page.waitForURL(/\/forts\/home\/chat\?channel=A/);
  await shell.waitForShell();
  // And one that comes while a fort is open.
  await page.evaluate(() => (window as any).__host.emit('workfort://open-route', '/forts/acme/chat?channel=B'));
  await page.waitForURL(/\/forts\/acme/);
});

test('in a browser, Settings says where forts are managed', async ({ page }) => {
  const shell = new ShellHarness(page, 'web');
  await shell.install();
  await page.goto(CHAT_PATH);
  await shell.waitForShell();
  await openList(page);
  await page.locator('[data-action="add-fort"]').click();
  await expect(page.locator('[data-forts-note]')).toBeVisible();
  await expect(page.locator('.fort-settings').getByRole('button', { name: /^More actions/ })).toHaveCount(0);
});

/** One picture per view, theme and size, for a review by eye. */
for (const theme of ['dark', 'light'] as const) {
  for (const [size, viewport] of SIZES) {
    test(`pictures (${theme}, ${size})`, async ({ page }, info) => {
      const shoot = async (view: string) => {
        // Dialogs and popovers fade in, on the page's own clock.
        await page.clock.runFor(1_000);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), view).toBe(true);
        await page.screenshot({ path: info.outputPath(`${view}-${size}-${theme}.png`), animations: 'disabled' });
      };
      await page.setViewportSize(viewport);
      await saveSettings(page, { 'wf-theme': theme });
      const shell = await start(page);
      await page.goto(CHAT_PATH);
      await shell.waitForShell();
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

      await page.locator('.app-launcher__trigger').click();
      await expect(page.locator('.app-launcher [data-action="forts"]')).toContainText('Home');
      await shoot('1-launcher');
      await page.locator('.app-launcher [data-action="forts"]').click();
      await expect(page.locator('.fort-list__row[data-fort="acme"]')).toContainText('Connected');
      await expect(page.locator('.fort-list__row[data-fort="down"]')).toContainText("Can't connect");
      await shoot('2-fort-list');

      await page.locator('[data-action="manage-forts"]').click();
      const settings = page.locator('.fort-settings');
      await expect(settings.locator('[data-fort="down"]')).toContainText("Can't connect");
      await shoot('3-settings');
      await settings.getByRole('button', { name: 'Add Fort' }).click();
      await expect(settings.locator('input[name="fort_address"]')).toBeVisible();
      await shoot('4-settings-add');
      await settings.locator('[data-form="add-fort"]').getByRole('button', { name: 'Cancel' }).click();
      await choose(page, 'Acme', 'Remove');
      await expect(page.locator('[data-dialog="remove-fort"]')).toContainText('signs out of the Fort and deletes');
      await shoot('5-settings-remove');

      await page.goto('/forts/down');
      await expect(page.locator('.fort-bar')).toContainText('Old lab');
      await page.clock.runFor(6_000);
      await expect(page.locator('[data-fort-down]')).toContainText("Can't connect to Old lab");
      await shoot('6-unreachable');
    });
  }
}
