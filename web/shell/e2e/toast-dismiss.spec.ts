// SPDX-License-Identifier: Apache-2.0
/**
 * The toasts at the top right, and the banners and critical alerts at the top
 * centre, close on a right-click, a swipe to either side, a two-finger tap and
 * with their own button.
 *
 * Set `SCREENSHOT_DIR` to also save a toast in both colour schemes.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';

const toast = (page: Page) => page.locator('[placement="top-right"] > void-toast', { hasText: 'Nexus disconnected' });

/** Whether the browser's menu was suppressed, for each right-click so far. */
const menusSuppressed = (page: Page) => page.evaluate(() => (window as any).__menusSuppressed);

async function recordMenus(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen: boolean[] = ((window as any).__menusSuppressed = []);
    window.addEventListener('contextmenu', (e) => seen.push(e.defaultPrevented));
  });
}

/** Opens the shell and disconnects a service, which shows a toast that stays. */
async function openWithToast(page: Page): Promise<ShellHarness> {
  const h = new ShellHarness(page, 'web');
  await h.install();
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  // The first service list is in: only a later change shows a toast.
  await expect(page.locator('.synthetic-remote')).toBeVisible();
  await recordMenus(page);
  h.setNexusConnected(false);
  await expect(toast(page)).toBeVisible();
  return h;
}

test('a right-click dismisses a toast and opens no browser menu', async ({ page }) => {
  await openWithToast(page);
  await toast(page).locator('void-toast-description').click({ button: 'right' });
  await expect(toast(page)).toHaveCount(0);
  expect(await menusSuppressed(page)).toEqual([true]);
});

test('the close button still dismisses a toast', async ({ page }) => {
  await openWithToast(page);
  await toast(page).getByRole('button', { name: 'Dismiss' }).click();
  await expect(toast(page)).toHaveCount(0);
});

test('a right-click on selected toast text keeps the toast and the browser menu', async ({ page }) => {
  await openWithToast(page);
  const text = toast(page).locator('void-toast-description');
  await text.evaluate((el) => getSelection()!.selectAllChildren(el));
  await text.click({ button: 'right' });
  await expect.poll(() => menusSuppressed(page)).toEqual([false]);
  await expect(toast(page)).toBeVisible();
});

const card = (page: Page) => page.locator('.shell-banners void-toast');

async function openShell(page: Page): Promise<ShellHarness> {
  const h = new ShellHarness(page, 'web');
  await h.install();
  await page.goto(CHAT_PATH);
  await h.waitForShell();
  await recordMenus(page);
  return h;
}

/** Each kind of card at the top centre. */
const CARDS: Record<string, (page: Page, h: ShellHarness) => Promise<unknown>> = {
  'an update banner': (page) =>
    page.evaluate(() => {
      // Busy, so the update shows a banner instead of reloading.
      const busy = document.createElement('div');
      busy.setAttribute('data-wf-busy', 'true');
      document.body.append(busy);
      window.dispatchEvent(
        new CustomEvent('workfort:update-available', {
          detail: { service: 'chat', label: 'Chat', version: '1.2.3', ui_hash: 'abc123' },
        }),
      );
    }),
  'a critical alert': (_page, h) => h.sendCritical('#human-needed', 'Approval link expires in 15 minutes'),
};

for (const [name, show] of Object.entries(CARDS)) {
  test(`a right-click dismisses ${name} and opens no browser menu`, async ({ page }) => {
    const h = await openShell(page);
    await show(page, h);
    await expect(card(page)).toHaveCount(1);
    await card(page).locator('void-toast-description').click({ button: 'right' });
    await expect(card(page)).toHaveCount(0);
    expect(await menusSuppressed(page)).toEqual([true]);
  });

  test(`a right-click on selected text keeps ${name} and the browser menu`, async ({ page }) => {
    const h = await openShell(page);
    await show(page, h);
    const text = card(page).locator('void-toast-description');
    await text.evaluate((el) => getSelection()!.selectAllChildren(el));
    await text.click({ button: 'right' });
    await expect.poll(() => menusSuppressed(page)).toEqual([false]);
    await expect(card(page)).toHaveCount(1);
  });
}

test('a right-click on a critical alert marks it read', async ({ page }) => {
  const h = await openShell(page);
  const id = await h.sendCritical('#human-needed', 'now');
  await expect(page.locator('.notification-badge')).toHaveText('1');
  await card(page).locator('void-toast-title').click({ button: 'right' });
  await expect(card(page)).toHaveCount(0);
  await expect(page.locator('.notification-badge')).toHaveCount(0);
  await expect.poll(() => h.isReadOnServer(id)).toBe(true);
});

test.describe('by touch', () => {
  test.use({ hasTouch: true });
  test.skip(({ browserName }) => browserName !== 'chromium', 'real touch input needs the DevTools protocol');

  type Point = { x: number; y: number };

  /** Puts fingers down at the first step, moves them through the others and lifts them one by one. */
  async function touch(page: Page, steps: Point[][]): Promise<void> {
    const cdp = await page.context().newCDPSession(page);
    const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', fingers: Point[]) =>
      cdp.send('Input.dispatchTouchEvent', { type, touchPoints: fingers.map((p, id) => ({ ...p, id })) });
    await send('touchStart', steps[0]);
    for (const step of steps.slice(1)) await send('touchMove', step);
    const last = steps[steps.length - 1];
    for (let left = last.length - 1; left >= 0; left--) await send('touchEnd', last.slice(0, left));
    await cdp.detach();
  }

  /** The centre of `target`, once it has stopped moving. */
  async function centre(target: Locator): Promise<Point> {
    await target.click({ trial: true });
    const box = (await target.boundingBox())!;
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }

  const swipe = async (page: Page, target: Locator, dx: number) => {
    const { x, y } = await centre(target);
    await touch(page, Array.from({ length: 11 }, (_, i) => [{ x: x + (dx * i) / 10, y }]));
  };
  const twoFingerTap = async (page: Page, target: Locator) => {
    const { x, y } = await centre(target);
    await touch(page, [[{ x: x - 20, y }, { x: x + 20, y }]]);
  };

  const GESTURES: Record<string, (page: Page, target: Locator) => Promise<void>> = {
    'a swipe to the left': (page, target) => swipe(page, target, -120),
    'a swipe to the right': (page, target) => swipe(page, target, 120),
    'a two-finger tap': twoFingerTap,
  };

  for (const [gesture, perform] of Object.entries(GESTURES)) {
    test(`${gesture} dismisses a toast`, async ({ page }) => {
      await openWithToast(page);
      await perform(page, toast(page).locator('void-toast-description'));
      await expect(toast(page)).toHaveCount(0);
    });

    for (const [name, show] of Object.entries(CARDS)) {
      test(`${gesture} dismisses ${name}`, async ({ page }) => {
        const h = await openShell(page);
        await show(page, h);
        await perform(page, card(page).locator('void-toast-description'));
        await expect(card(page)).toHaveCount(0);
      });
    }
  }

  test('a tap on the text of a toast or a banner keeps it', async ({ page }) => {
    const h = await openWithToast(page);
    await CARDS['an update banner'](page, h);
    // The disconnected service has a banner of its own.
    const update = card(page).filter({ hasText: 'Update ready for Chat' });
    const text = update.locator('void-toast-description');
    await touch(page, [[await centre(toast(page).locator('void-toast-description'))]]);
    await touch(page, [[await centre(text)]]);
    // Both are still there after the taps: a gesture that does close one of them has something to close.
    await expect(update).toHaveCount(1);
    await swipe(page, text, 120);
    await expect(update).toHaveCount(0);
    await expect(card(page)).toHaveCount(1);
    await expect(toast(page)).toBeVisible();
  });

  /** Marks the loaded page, so that a reload shows. */
  const mark = (page: Page) => page.evaluate(() => void ((window as any).__marked = true));
  const marked = (page: Page) => page.evaluate(() => (window as any).__marked === true);

  test('a tap on Reload in the update banner reloads', async ({ page }) => {
    const h = await openShell(page);
    await CARDS['an update banner'](page, h);
    await mark(page);
    const reload = await centre(card(page).getByRole('button', { name: 'Reload' }));
    await Promise.all([page.waitForEvent('load'), touch(page, [[reload]])]);
    expect(await marked(page)).toBe(false);
  });

  test('a swipe that starts on Reload dismisses the banner without reloading', async ({ page }) => {
    const h = await openShell(page);
    await CARDS['an update banner'](page, h);
    await mark(page);
    await swipe(page, card(page).getByRole('button', { name: 'Reload' }), -120);
    await expect(card(page)).toHaveCount(0);
    expect(await marked(page)).toBe(true);
  });

  test('a tap on Open in a critical alert goes to its message', async ({ page }) => {
    const h = await openShell(page);
    await CARDS['a critical alert'](page, h);
    await touch(page, [[await centre(card(page).getByRole('button', { name: 'Open' }))]]);
    await h.waitForRemote('A');
    await expect(card(page)).toHaveCount(0);
  });

  test('the buttons of an alert are 44px high on a touch screen', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const h = await openShell(page);
    await CARDS['a critical alert'](page, h);
    for (const name of ['Dismiss', 'Open']) {
      const box = (await card(page).getByRole('button', { name }).boundingBox())!;
      expect(box.height, name).toBeGreaterThanOrEqual(44);
    }
    const { x, y } = await centre(card(page).getByRole('button', { name: 'Dismiss' }));
    await touch(page, [[{ x, y: y + 21 }]]);
    await expect(card(page)).toHaveCount(0);
    if (process.env.SCREENSHOT_DIR) {
      await h.sendCritical('Mention in #human-needed', 'infrastructure: **Two approvals** wait for you.', { minutesAgo: 2 });
      await expect(card(page)).toBeVisible();
      await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/critical-alert-touch.png` });
    }
  });

  test('a tap on the Dismiss button closes a toast', async ({ page }) => {
    await openWithToast(page);
    await touch(page, [[await centre(toast(page).getByRole('button', { name: 'Dismiss' }))]]);
    await expect(toast(page)).toHaveCount(0);
  });
});

for (const scheme of ['light', 'dark'] as const) {
  test(`screenshots (${scheme})`, async ({ page }) => {
    const dir = process.env.SCREENSHOT_DIR;
    test.skip(!dir, 'SCREENSHOT_DIR not set');
    await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
    await openWithToast(page);
    // Only the short message: the banner of the same service has its own pictures.
    await card(page).getByRole('button', { name: 'Dismiss' }).click();
    for (const [name, width] of [['desktop', 1280], ['phone', 390]] as const) {
      await page.setViewportSize({ width, height: 844 });
      await page.waitForTimeout(300);
      await page.screenshot({ path: `${dir}/toast-${name}-${scheme}.png` });
    }
  });
}
