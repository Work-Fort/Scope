// SPDX-License-Identifier: Apache-2.0
/**
 * The Settings dialog keeps its place and size on every tab, so the tabs stay
 * under the pointer. A long tab scrolls below the title and the tab strip.
 *
 * `SETTINGS_SIZE_SHOTS=<dir>` saves review screenshots in both colour schemes.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness, type Mode } from './harness';
import { stackUpdates } from '../src/lib/local-stack.fixture';

const SHOTS = process.env.SETTINGS_SIZE_SHOTS;
const WEB_TABS = ['general', 'forts', 'notifications', 'theme', 'access', 'about'];
const DESKTOP_TABS = ['general', 'sharing', 'forts', 'notifications', 'theme', 'access', 'local', 'about'];

// Headless Chromium hides scrollbars, and with them the jitter they cause.
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

const dialog = (page: Page) => page.locator('void-dialog.settings');
const surface = (page: Page) => dialog(page).getByRole('dialog', { name: 'Settings' });
const strip = (page: Page) => dialog(page).locator('void-tabs-list');
const tab = (page: Page, value: string) => dialog(page).locator(`void-tabs-trigger[value="${value}"]`);

interface Options {
  scheme?: 'dark' | 'light';
  textScale?: number;
}

async function openSettings(page: Page, mode: Mode, { scheme = 'dark', textScale = 1 }: Options = {}): Promise<void> {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(
    ([theme, scale]) => {
      localStorage.setItem('wf-theme', theme);
      localStorage.setItem('wf-text-scale', scale);
    },
    [scheme, String(textScale)] as const,
  );
  const h = new ShellHarness(page, mode);
  await h.install();
  if (mode === 'desktop') {
    // A Local WorkFort on this machine, which adds its tab.
    await page.addInitScript((updates) => {
      Object.assign((window as any).__host.commands, {
        get_local_stack_updates: () => updates,
        get_device_bridge_status: () => ({
          enabled: true, phones_enabled: true, serial_enabled: true, browsers_enabled: true, connection: 'connected', error: null, local_listen: null, devices: [],
        }),
      });
    }, stackUpdates({ pending: false }));
  }
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  // The shell asks for the Local WorkFort a few seconds after start.
  if (mode === 'desktop') await page.clock.fastForward(9000);
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.locator('void-dropdown-menu-item[value="settings"]').click();
  await expect(tab(page, 'general')).toBeVisible();
  if (mode === 'desktop') await expect(tab(page, 'local')).toHaveCount(1);
  await settle(page);
}

/** Lets the opening transition and the layout after a tab switch finish. */
async function settle(page: Page): Promise<void> {
  const running = () =>
    document
      .getAnimations()
      .filter((a) => a.timeline === document.timeline && a.effect?.getComputedTiming().endTime !== Infinity).length;
  await expect.poll(() => page.evaluate(running)).toBe(0);
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
}

async function show(page: Page, value: string): Promise<void> {
  await tab(page, value).click();
  await expect(tab(page, value)).toHaveAttribute('aria-selected', 'true');
  await expect(dialog(page).locator(`void-tabs-content[value="${value}"] > *`).first()).toBeVisible();
  await settle(page);
}

async function boxes(page: Page) {
  return { dialog: (await surface(page).boundingBox())!, strip: (await strip(page).boundingBox())! };
}

type Boxes = Awaited<ReturnType<typeof boxes>>;

function expectSame(now: Boxes, before: Boxes, step: string): void {
  for (const part of ['dialog', 'strip'] as const) {
    for (const side of ['x', 'y', 'width', 'height'] as const) {
      expect(Math.abs(now[part][side] - before[part][side]), `${step}: ${part} ${side}`).toBeLessThanOrEqual(1);
    }
  }
}

/** The shown tab's panel, which scrolls below the strip. Sharing scrolls in its lists only. */
const body = (page: Page) =>
  dialog(page)
    .locator('void-tabs-content[active] > :is(.settings-panel, .sharing)')
    .evaluate((el) => ({ top: el.scrollTop, room: el.scrollHeight - el.clientHeight, sideways: el.scrollWidth - el.clientWidth }));

/** Every tab, there and back, leaves the dialog and the strip where they were. */
async function expectSteady(page: Page, tabs: string[]): Promise<void> {
  await expect(dialog(page).locator('void-tabs-trigger')).toHaveCount(tabs.length);
  const start = await boxes(page);
  for (const value of [...tabs, ...[...tabs].reverse()]) {
    await show(page, value);
    expectSame(await boxes(page), start, value);
    expect((await body(page)).sideways, `${value}: nothing to scroll sideways`).toBeLessThanOrEqual(0);
  }
}

async function expectInViewport(page: Page): Promise<void> {
  const { width, height } = page.viewportSize()!;
  const { dialog: box } = await boxes(page);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  expect(box.y + box.height).toBeLessThanOrEqual(height);
}

/** A picture of the strip once two in a row are the same: a late frame is not a change. */
async function stripPicture(page: Page): Promise<Buffer> {
  let last = await strip(page).screenshot();
  await expect
    .poll(async () => {
      const previous = last;
      last = await strip(page).screenshot();
      return last.equals(previous);
    }, 'the strip stops changing')
    .toBe(true);
  return last;
}

/**
 * The pixels that clearly differ, and where. A row showing through changes a
 * colour channel by over 100 of 255; rasterising the same strip again may round
 * a few pixels differently, which nobody can see.
 */
async function visibleChange(page: Page, before: Buffer, after: Buffer) {
  return page.evaluate(
    async ([a, b]) => {
      const pixels = async (png: string) => {
        const image = new Image();
        image.src = `data:image/png;base64,${png}`;
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext('2d')!;
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, image.width, image.height);
      };
      const [one, two] = [await pixels(a), await pixels(b)];
      const sameSize = one.width === two.width && one.height === two.height;
      let count = 0;
      let largest = 0;
      const xs: number[] = [];
      const ys: number[] = [];
      for (let i = 0; sameSize && i < one.data.length; i += 4) {
        const change = Math.max(...[0, 1, 2].map((c) => Math.abs(one.data[i + c]! - two.data[i + c]!)));
        largest = Math.max(largest, change);
        if (change <= 32) continue;
        count++;
        xs.push((i / 4) % one.width);
        ys.push(Math.floor(i / 4 / one.width));
      }
      const range = (list: number[]) => (list.length ? `${Math.min(...list)}-${Math.max(...list)}` : 'none');
      return { sameSize, count, where: `x ${range(xs)}, y ${range(ys)}, largest change ${largest}` };
    },
    [before.toString('base64'), after.toString('base64')] as const,
  );
}

/** The Theme tab scrolls to its end under a strip and an Undo / Reset bar that stay put. */
async function expectThemeScrolls(page: Page): Promise<void> {
  await show(page, 'theme');
  const start = await boxes(page);
  const title = await dialog(page).locator('void-dialog-title').boundingBox();
  expect((await body(page)).room).toBeGreaterThan(0);

  await dialog(page).locator('.theme-settings').hover();
  await settle(page);
  const tabs = await stripPicture(page);
  await page.mouse.wheel(0, 5000);
  await expect.poll(async () => { const { top, room } = await body(page); return room - top; }).toBeLessThanOrEqual(1);
  await settle(page);

  expectSame(await boxes(page), start, 'Theme scrolled');
  expect(await dialog(page).locator('void-dialog-title').boundingBox()).toEqual(title);
  await expect(surface(page).getByRole('button', { name: 'Close' })).toBeInViewport({ ratio: 1 });
  await expect(strip(page)).toBeInViewport({ ratio: 1 });
  // No row shows through the strip, also not where its ends fade out.
  const scrolled = await stripPicture(page);
  const change = await visibleChange(page, tabs, scrolled);
  if (!change.sameSize || change.count) {
    await test.info().attach('strip-before', { body: tabs, contentType: 'image/png' });
    await test.info().attach('strip-scrolled', { body: scrolled, contentType: 'image/png' });
  }
  expect(change.sameSize, 'the strip pictures have one size').toBe(true);
  expect(change.count, `the strip looks the same (${change.where})`).toBe(0);
  // Flush with the top of the panel, never a gap that the rows show through.
  const panel = (await dialog(page).locator('void-tabs-content[active] > .settings-panel').boundingBox())!;
  const toolbar = (await dialog(page).locator('.theme-settings__toolbar').boundingBox())!;
  expect(panel.y).toBeGreaterThanOrEqual(start.strip.y + start.strip.height);
  expect(Math.abs(toolbar.y - panel.y)).toBeLessThanOrEqual(1);

  // Nor past the sides of the strip and the bar, where a letter's edge sticks out
  // when the centred dialog lands on half a pixel. Rows that are one loud block,
  // 1px wider on each side, show such a gap wherever the list is scrolled to.
  const left = Math.floor(start.strip.x);
  const top = Math.ceil(start.strip.y);
  const clip = {
    x: left,
    y: top,
    width: Math.ceil(start.strip.x + start.strip.width) - left,
    height: Math.floor(toolbar.y + toolbar.height) - 1 - top,
  };
  const plain = await page.screenshot({ clip });
  await page.addStyleTag({ content: '.theme-settings { background: #f0f; box-shadow: 0 0 0 1px #f0f; }' });
  await settle(page);
  const loud = await visibleChange(page, plain, await page.screenshot({ clip }));
  expect(loud.count, `nothing shows past the strip and the bar (${loud.where})`).toBe(0);
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1440, height: 900 },
  { width: 480, height: 640 },
  // A phone on its side: Voidable scrolls the whole dialog, not its body.
  { width: 640, height: 270 },
]) {
  test(`every tab keeps the dialog in place at ${viewport.width}x${viewport.height}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openSettings(page, 'web');
    await expectInViewport(page);
    await expectSteady(page, WEB_TABS);
    if (viewport.height > 280) await expectThemeScrolls(page);
  });
}

test('the desktop app with a Local WorkFort tab keeps the dialog in place', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openSettings(page, 'desktop');
  // All the tabs fit, so none slides sideways under the pointer either.
  expect(await strip(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await expectSteady(page, DESKTOP_TABS);
  await expectThemeScrolls(page);
});

test('a narrow window with more tabs than fit keeps the dialog in place', async ({ page }) => {
  await page.setViewportSize({ width: 480, height: 640 });
  await openSettings(page, 'desktop');
  expect(await strip(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBeGreaterThan(0);
  await expectInViewport(page);
  await expectSteady(page, DESKTOP_TABS);
  await expectThemeScrolls(page);
});

test('the largest text zoom keeps the dialog in place', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await openSettings(page, 'web', { textScale: 1.8 });
  await expectInViewport(page);
  await expectSteady(page, WEB_TABS);
  await expectThemeScrolls(page);
});

for (const scheme of ['dark', 'light'] as const) {
  test(`screenshots (${scheme})`, async ({ page }) => {
    test.skip(!SHOTS, 'SETTINGS_SIZE_SHOTS not set');
    await page.setViewportSize({ width: 1280, height: 800 });
    await openSettings(page, 'desktop', { scheme });
    const shot = (name: string) => page.screenshot({ path: `${SHOTS}/${name}-${scheme}.png` });
    for (const value of DESKTOP_TABS) {
      await show(page, value);
      await shot(value);
    }
    await show(page, 'theme');
    await dialog(page).locator('.theme-settings').hover();
    await page.mouse.wheel(0, 300);
    await expect.poll(async () => (await body(page)).top).toBeGreaterThan(0);
    await settle(page);
    await shot('theme-scrolled');
    await page.setViewportSize({ width: 480, height: 640 });
    await settle(page);
    await shot('theme-480x640');
  });
}
