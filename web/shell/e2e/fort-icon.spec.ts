// SPDX-License-Identifier: Apache-2.0
/** A fort's own icon: setting it in Settings, and where people see it. */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';
import { savedSettings, saveSettings, serveLook } from './settings';

const SIZES = [16, 24, 32, 48, 64, 128, 256, 512];
const FORTS = {
  Embedded: { name: FORT, label: 'Home Fort', local: true, embedded: true, signed_in: true },
  Connected: { name: FORT, label: 'Home Fort', local: false, pylon: 'https://home.example', signed_in: true },
};
const OTHERS = [
  { name: 'production', label: 'Production', local: false, pylon: 'https://production.example', signed_in: true, direct: true },
  { name: 'staging', label: 'Staging', local: false, pylon: 'https://staging.example', signed_in: true, direct: true },
];
const version = (digit: string) => digit.repeat(64);

/** A picture drawn by the browser itself: a house, or mountains. */
async function picture(page: Page, kind: 'house' | 'mountain', width = 640, height = 512): Promise<Buffer> {
  const url = await page.evaluate(([k, w, h]) => {
    const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
    const c = canvas.getContext('2d')!;
    const shape = (color: string, ...points: number[][]) => {
      c.fillStyle = color;
      c.beginPath();
      for (const [x, y] of points) c.lineTo(w / 2 + (x - 256) * (h / 512), y * (h / 512));
      c.fill();
    };
    c.fillStyle = k === 'house' ? '#ea580c' : '#4f46e5';
    c.fillRect(0, 0, w, h);
    if (k === 'house') {
      shape('#fff7ed', [256, 90], [460, 270], [410, 270], [410, 440], [102, 440], [102, 270], [52, 270]);
      shape('#9a3412', [215, 310], [297, 310], [297, 440], [215, 440]);
      shape('#fde68a', [400, 50], [460, 50], [460, 110], [400, 110]);
    } else shape('#ffffff', [60, 400], [200, 180], [280, 300], [340, 220], [460, 400]);
    return canvas.toDataURL('image/png');
  }, [kind, width, height] as const);
  return Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
}

/** Pylon's side of it, for every fort. */
class Icons {
  readonly of = new Map<string, { version: string; png: Buffer }>();
  readonly asked: string[] = [];
  readonly saved: Buffer[] = [];
  canEdit = true;
  signedIn = true;
  refuse = 0;
  /** Keeps the fort's answers waiting, so that its loading screen stays. */
  hold: Promise<void> | null = null;

  info(fort: string, mine = true) {
    const icon = this.of.get(fort);
    return { ...(icon ? { sha256: icon.version, sizes: SIZES } : { sizes: [] }), ...(mine ? { can_edit: this.canEdit } : {}) };
  }

  async install(page: Page, shell: ShellHarness): Promise<void> {
    // WebKit doesn't tell Playwright what is in a Blob that a page sends; it does for plain bytes.
    await page.addInitScript(() => {
      const send = window.fetch;
      window.fetch = async (input, init) =>
        send(input, init?.body instanceof Blob ? { ...init, body: await init.body.arrayBuffer() } : init);
    });
    await page.route((url) => url.pathname === `/forts/${FORT}/api/services`, async (route) => {
      await this.hold;
      const body = { fort: FORT, services: shell.serviceEntries(), conflicts: [], ...(this.signedIn ? { fort_icon: this.info(FORT) } : {}) };
      // A page that left before the answer isn't there any more.
      await route.fulfill({ json: body }).catch(() => {});
    });
    await page.route((url) => url.pathname === `/forts/${FORT}/api/session`, (route) =>
      route.fulfill({ json: this.signedIn ? { authenticated: true, role: 'user' } : { authenticated: false } }));
    await page.route((url) => /^\/forts\/[^/]+\/api\/fort-icon$/.test(url.pathname), async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const fort = url.pathname.split('/')[2];
      this.asked.push(`${request.method()} ${fort} ${url.searchParams.get('size')}`);
      if (!this.signedIn) return route.fulfill({ status: 401, headers: { 'cache-control': 'no-store' } });
      if (request.method() === 'DELETE') {
        this.of.delete(fort);
        return route.fulfill({ status: 204 });
      }
      if (request.method() === 'PUT') {
        if (this.refuse) return route.fulfill({ status: this.refuse, json: { error: 'technical' } });
        const png = request.postDataBuffer();
        if (!png) throw new Error('the picture that the page sent is missing');
        this.saved.push(png);
        this.of.set(fort, { version: version(String(this.saved.length)), png });
        return route.fulfill({ json: this.info(fort) });
      }
      const icon = this.of.get(fort);
      if (!icon) return route.fulfill({ status: 404 });
      return route.fulfill({ body: icon.png, contentType: 'image/png', headers: { 'cache-control': 'private, no-cache', etag: `"${icon.version}"` } });
    });
  }
}

async function start(page: Page, fort: Record<string, unknown> = FORTS.Connected) {
  const shell = new ShellHarness(page, 'desktop');
  shell.fort = fort;
  shell.otherForts = OTHERS;
  await shell.install();
  const icons = new Icons();
  await icons.install(page, shell);
  await page.addInitScript(() => {
    const w = window as any;
    w.__WORKFORT_HOST__.capabilities.push('switch_fort', 'add_fort', 'rename_fort', 'remove_fort', 'check_fort');
    Object.assign(w.__host.commands, { switch_fort: () => null, check_fort: () => ({ reachable: true }) });
  });
  return { shell, icons };
}

const icon = (within: Locator) => within.locator('[data-fort-icon]');
const openMenu = async (page: Page) => {
  await page.locator('.app-launcher__trigger').click();
  await expect(page.locator('.app-launcher [data-action="forts"]')).toBeVisible();
};
const openSettings = async (page: Page) => {
  await openMenu(page);
  await page.locator('.app-launcher [data-action="forts"]').click();
  await page.locator('[data-action="manage-forts"]').click();
  await expect(page.locator('.fort-settings')).toBeVisible();
};
const choose = (page: Page, name: string, mimeType: string, buffer: Buffer) =>
  page.locator('[data-input="fort-icon"]').setInputFiles({ name, mimeType, buffer });
/** Width, height and some pixels of a PNG, as the browser reads it. */
const read = (page: Page, png: Buffer, points: number[][]) =>
  page.evaluate(async ([data, at]) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
    const canvas = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height });
    const c = canvas.getContext('2d')!;
    c.drawImage(bitmap, 0, 0);
    return { width: bitmap.width, height: bitmap.height, pixels: at.map(([x, y]) => [...c.getImageData(x, y, 1, 1).data.slice(0, 3)]) };
  }, [png.toString('base64'), points] as const);

for (const [kind, fort] of Object.entries(FORTS)) {
  test(`FortIconLoadingAndSwitcher (${kind})`, async ({ page }) => {
    const { shell, icons } = await start(page, fort);
    await page.goto(CHAT_PATH);
    await shell.waitForShell();

    // None yet: the WorkFort icon, and the way to add one.
    await openSettings(page);
    const part = page.locator('[data-group="fort-icon"]');
    await expect(part).toContainText('This Fort uses the WorkFort icon.');
    await expect(icon(part)).toHaveAttribute('data-fort-icon', 'default');
    await expect(part.getByRole('button', { name: 'Remove' })).toHaveCount(0);
    expect(icons.asked).toEqual([]);

    // Set.
    await choose(page, 'house.png', 'image/png', await picture(page, 'house'));
    const dialog = page.locator('[data-dialog="fort-icon"]');
    await expect(dialog).toContainText('Icon of Home Fort');
    await dialog.locator('[data-action="save-icon"]').click();
    await expect(part).toContainText('Everybody in this Fort sees it.');
    await expect(icon(part)).toHaveAttribute('data-fort-icon', 'own');
    await expect(icon(page.locator(`.fort-settings__row[data-fort="${FORT}"]`))).toHaveAttribute('data-fort-icon', 'own');
    await page.locator('void-dialog.settings').getByRole('button', { name: 'Close' }).click();
    await openMenu(page);
    await expect(icon(page.locator('.app-launcher [data-action="forts"]'))).toHaveAttribute('data-fort-icon', 'own');

    // Reload: the loading screen has it before the fort answered anything.
    let answer = () => {};
    icons.hold = new Promise((resolve) => (answer = resolve));
    await page.reload();
    await expect(icon(page.locator('.fort-loading'))).toHaveAttribute('data-fort-icon', 'own');
    await expect(page.locator('.fort-loading')).toContainText('Home Fort');
    icons.hold = null;
    answer();
    await shell.waitForShell();

    // Another fort doesn't get it, and this one still has it in the list there.
    await openMenu(page);
    await page.locator('.app-launcher [data-action="forts"]').click();
    const row = (name: string) => page.locator(`.fort-list__row[data-fort="${name}"]`);
    await expect(icon(row(FORT))).toHaveAttribute('data-fort-icon', 'own');
    await expect(icon(row('production'))).toHaveAttribute('data-fort-icon', 'default');
    await row('production').locator('.fort-list__open').click();
    await page.waitForURL(/\/forts\/production/);
    const bar = page.locator('.fort-bar [data-action="forts"]');
    await expect(bar).toContainText('Production');
    await expect(icon(bar)).toHaveAttribute('data-fort-icon', 'default');
    await bar.click();
    await expect(icon(page.locator(`.fort-bar .fort-list__row[data-fort="${FORT}"]`))).toHaveAttribute('data-fort-icon', 'own');
    await page.locator(`.fort-bar .fort-list__row[data-fort="${FORT}"] .fort-list__open`).click();
    await shell.waitForShell();

    // Somebody else changes it: the page shows it at once.
    await openMenu(page);
    const button = page.locator('.app-launcher [data-action="forts"]');
    await expect(icon(button)).toHaveAttribute('data-fort-icon', 'own');
    icons.of.set(FORT, { version: version('f'), png: await picture(page, 'mountain') });
    const push = () => shell.sendShellFrame({ type: 'services_changed', data: shell.serviceEntries(), fort_wide: true, fort_icon: icons.info(FORT, false) });
    push();
    await expect(icon(button).locator('img')).toHaveAttribute('src', new RegExp(`v=${version('f')}`));
    await expect(icon(button)).toHaveAttribute('data-fort-icon', 'own');

    // Remove.
    await button.click();
    await page.locator('[data-action="manage-forts"]').click();
    await part.getByRole('button', { name: 'Remove' }).click();
    await expect(part).toContainText('This Fort uses the WorkFort icon.');
    await expect(page.locator('[data-fort-icon="own"]')).toHaveCount(0);
    icons.hold = new Promise((resolve) => (answer = resolve));
    await page.reload();
    await expect(icon(page.locator('.fort-loading'))).toHaveAttribute('data-fort-icon', 'default');
    await expect(icon(page.locator('.fort-loading')).locator('img')).toHaveJSProperty('complete', true);
    answer();
  });
}

test('nothing of the icon is left once the user is signed out', async ({ page }) => {
  const { shell, icons } = await start(page);
  icons.of.set(FORT, { version: version('a'), png: await picture(page, 'house') });
  await page.goto(CHAT_PATH);
  await shell.waitForShell();
  const stored = () => savedSettings(page).get(`wf-fort-icon:${FORT}`);
  await expect.poll(stored).toBe(version('a'));
  expect(await page.evaluate(() => [...Object.keys(localStorage), ...Object.keys(sessionStorage)].filter((key) => key.startsWith('wf-')))).toEqual([]);

  // The session ended elsewhere: the early request gets 401.
  icons.signedIn = false;
  let answer = () => {};
  icons.hold = new Promise((resolve) => (answer = resolve));
  await page.reload();
  await expect.poll(stored).toBeUndefined();
  await expect(icon(page.locator('.fort-loading'))).toHaveAttribute('data-fort-icon', 'default');
  await expect(icon(page.locator('.fort-loading')).locator('img')).toHaveCount(1);
  answer();
});

test('a page that nobody is signed in to does not even ask for the icon', async ({ page }) => {
  const { icons } = await start(page);
  icons.of.set(FORT, { version: version('a'), png: await picture(page, 'house') });
  await saveSettings(page, { [`wf-fort-icon:${FORT}`]: version('a') });
  // What scope-server says then: these settings are a user's.
  await page.route('**/api/shell-preferences', (route) => route.fulfill({ status: 401 }));
  icons.signedIn = false;
  let answer = () => {};
  icons.hold = new Promise((resolve) => (answer = resolve));
  await page.goto(CHAT_PATH);
  await expect(icon(page.locator('.fort-loading'))).toHaveAttribute('data-fort-icon', 'default');
  expect(icons.asked).toEqual([]);
  answer();
});

test('without the permission there is no part for it, but the icon shows', async ({ page }) => {
  const { shell, icons } = await start(page);
  icons.canEdit = false;
  icons.of.set(FORT, { version: version('a'), png: await picture(page, 'house') });
  await page.goto(CHAT_PATH);
  await shell.waitForShell();
  await openSettings(page);
  await expect(icon(page.locator(`.fort-settings__row[data-fort="${FORT}"]`))).toHaveAttribute('data-fort-icon', 'own');
  await expect(page.locator('[data-group="fort-icon"]')).toHaveCount(0);
});

test('moves and zooms the picture, and sends the finished square', async ({ page }) => {
  const { shell, icons } = await start(page);
  await page.goto(CHAT_PATH);
  await shell.waitForShell();
  await openSettings(page);
  // Red, green and blue, each as wide as the picture is high.
  const stripes = Buffer.from(await page.evaluate(() => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 1800, height: 600 });
    const c = canvas.getContext('2d')!;
    ['#ff0000', '#00ff00', '#0000ff'].forEach((color, i) => { c.fillStyle = color; c.fillRect(i * 600, 0, 600, 600); });
    return canvas.toDataURL('image/png').split(',')[1];
  }), 'base64');
  const corners = [[8, 8], [500, 500]];
  const dialog = page.locator('[data-dialog="fort-icon"]');
  const save = dialog.locator('[data-action="save-icon"]');
  await choose(page, 'stripes.png', 'image/png', stripes);
  const stage = dialog.locator('.icon-crop__picture');
  await expect(stage).toBeVisible();
  await page.clock.runFor(1_000);

  // Dragged to the right by more than there is: the left end.
  const box = (await stage.boundingBox())!;
  await page.mouse.move(box.x + 20, box.y + 100);
  await page.mouse.down();
  for (const x of [120, 240]) await page.mouse.move(box.x + x, box.y + 100);
  await page.mouse.move(box.x + 420, box.y + 100);
  await page.mouse.up();
  await save.click();
  await expect(dialog).not.toHaveAttribute('open');
  expect(await read(page, icons.saved[0], corners)).toEqual({ width: 512, height: 512, pixels: [[255, 0, 0], [255, 0, 0]] });

  // Zoomed in with the wheel, then moved with the keys.
  await choose(page, 'stripes.png', 'image/png', stripes);
  await expect(stage).toBeVisible();
  await stage.hover();
  await page.mouse.wheel(0, -2_000);
  await expect(dialog.locator('void-slider')).toHaveJSProperty('value', 4);
  await stage.focus();
  for (let i = 0; i < 140; i++) await page.keyboard.press('ArrowLeft');
  await save.click();
  await expect.poll(() => icons.saved.length).toBe(2);
  // No larger than what was cut out.
  expect(await read(page, icons.saved[1], [[4, 4], [140, 140]])).toEqual({ width: 150, height: 150, pixels: [[0, 0, 255], [0, 0, 255]] });
});

test('the window stays open and says why a picture is refused', async ({ page }) => {
  const { shell, icons } = await start(page);
  await page.goto(CHAT_PATH);
  await shell.waitForShell();
  await openSettings(page);
  const dialog = page.locator('[data-dialog="fort-icon"]');
  const save = dialog.locator('[data-action="save-icon"]');
  await choose(page, 'logo.png', 'image/png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));
  await expect(dialog.getByRole('alert')).toHaveText("This file type doesn't work. Use PNG, JPEG or WebP.");
  await expect(save).toHaveJSProperty('disabled', true);
  await choose(page, 'broken.png', 'image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
  await expect(dialog.getByRole('alert')).toHaveText("This picture can't be opened. Choose another one.");
  await choose(page, 'house.png', 'image/png', await picture(page, 'house'));
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  for (const [status, text] of [[403, "You can't change the icon of this Fort."], [502, 'The icon could not be saved. Try again.']] as const) {
    icons.refuse = status;
    await save.click();
    await expect(dialog.getByRole('alert')).toHaveText(text);
  }
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('[data-group="fort-icon"]')).toContainText('This Fort uses the WorkFort icon.');
  expect(icons.saved).toEqual([]);
});

/** One picture per view, theme and size, for a review by eye. */
for (const theme of ['dark', 'light'] as const) {
  for (const [size, viewport] of [['1440', { width: 1440, height: 900 }], ['390', { width: 390, height: 844 }]] as const) {
    test(`pictures (${theme}, ${size})`, async ({ page }, info) => {
      const shoot = async (view: string) => {
        await page.clock.runFor(1_000);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), view).toBe(true);
        await page.screenshot({ path: info.outputPath(`${view}-${size}-${theme}.png`), animations: 'disabled' });
      };
      await page.setViewportSize(viewport);
      await serveLook(page);
      await saveSettings(page, { 'wf-theme': theme, 'wf-fort-icon:production': version('e') });
      const { shell, icons } = await start(page);
      icons.of.set('production', { version: version('e'), png: await picture(page, 'mountain', 512) });
      await page.goto(CHAT_PATH);
      await shell.waitForShell();
      await openSettings(page);
      const part = page.locator('[data-group="fort-icon"]');
      await part.scrollIntoViewIfNeeded();
      await shoot('2-settings-without');

      const dialog = page.locator('[data-dialog="fort-icon"]');
      await choose(page, 'logo.svg', 'image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));
      await expect(dialog.getByRole('alert')).toBeVisible();
      await shoot('4-refused');
      await choose(page, 'house.png', 'image/png', await picture(page, 'house'));
      await expect(dialog.locator('.icon-crop__previews li')).toHaveCount(4);
      await shoot('3-crop');
      await choose(page, 'logo.svg', 'image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));
      await expect(dialog.getByRole('alert')).toBeVisible();
      await shoot('5-refused-with-picture');
      await dialog.locator('[data-action="save-icon"]').click();
      await expect(icon(part)).toHaveAttribute('data-fort-icon', 'own');
      await shoot('1-settings-with');
      await page.locator('void-dialog.settings').getByRole('button', { name: 'Close' }).click();

      await openMenu(page);
      await expect(icon(page.locator('.app-launcher [data-action="forts"]'))).toHaveAttribute('data-fort-icon', 'own');
      await shoot('6-menu-closed');
      await page.locator('.app-launcher [data-action="forts"]').click();
      await expect(icon(page.locator('.fort-list__row[data-fort="production"]'))).toHaveAttribute('data-fort-icon', 'own');
      await shoot('7-menu-open');

      let answer = () => {};
      icons.hold = new Promise((resolve) => (answer = resolve));
      await page.reload();
      await expect(icon(page.locator('.fort-loading'))).toHaveAttribute('data-fort-icon', 'own');
      await shoot('8-loading');
      answer();
    });
  }
}
