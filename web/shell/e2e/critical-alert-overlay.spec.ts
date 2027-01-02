// SPDX-License-Identifier: Apache-2.0
/**
 * A critical alert over what is open on top of the page: a picture of a Chat
 * decision in the full-screen viewer, or a dialog. Its buttons work at once.
 * Dismiss leaves the viewer and its zoom alone; Open closes what is open and
 * then goes to the message, unless a dialog with unsaved text stays open.
 *
 * Presses go to coordinates, so that an alert that is only drawn on top fails.
 * Set `SCREENSHOT_DIR` to also save the alert over the viewer.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, ShellHarness } from './harness';

const alerts = (page: Page) => page.locator('[data-critical-alert]');
const viewer = (page: Page) => page.locator('#decision-image dialog.void-lightbox-viewer');
const shownWidth = (page: Page) =>
  page.locator('#decision-image .void-lightbox-viewer-stage img').evaluate((el) => Math.round(el.getBoundingClientRect().width));

/** The shell with channel B of Chat open and, in it, a decision with a picture, as Chat's question card has it. */
async function openChat(page: Page): Promise<ShellHarness> {
  const h = new ShellHarness(page, 'web');
  await h.install();
  await page.goto(`${CHAT_PATH}?channel=B`);
  await h.waitForShell();
  await h.waitForRemote('B');
  await page.evaluate(() => {
    const canvas = Object.assign(document.createElement('canvas'), { width: 1200, height: 800 });
    const ink = canvas.getContext('2d')!;
    ink.fillStyle = '#2b6cb0';
    ink.fillRect(0, 0, 1200, 800);
    ink.fillStyle = '#f6e05e';
    ink.fillRect(300, 200, 600, 400);
    const card = document.createElement('div');
    card.style.paddingTop = '240px'; // below an alert, also on a phone
    card.innerHTML = `<void-image id="decision-image" lightbox-group="question-1">
      <img src="${canvas.toDataURL()}" width="1200" height="800" alt="Option A" style="width: 12rem"></void-image>`;
    document.querySelector('.synthetic-remote')!.prepend(card);
  });
  return h;
}

/** Presses the middle of what has the name, with a mouse or a finger, where it is on the screen. */
async function press(page: Page, name: string, touch: boolean): Promise<void> {
  const button = alerts(page).first().getByRole('button', { name });
  await expect(button).toBeVisible();
  // Until it has stopped moving.
  let last = '';
  await expect.poll(async () => {
    const now = JSON.stringify(await button.boundingBox());
    const still = now === last;
    last = now;
    return still;
  }).toBe(true);
  const box = (await button.boundingBox())!;
  const at = [box.x + box.width / 2, box.y + box.height / 2] as const;
  await (touch ? page.touchscreen.tap(...at) : page.mouse.click(...at));
}

async function openViewer(page: Page, touch: boolean): Promise<void> {
  const picture = page.getByRole('button', { name: 'View image: Option A' });
  await (touch ? picture.tap() : picture.click());
  await expect(viewer(page)).toBeVisible();
}

/** Enlarges the picture and returns how wide it is then. */
async function zoomIn(page: Page): Promise<number> {
  const fitted = await shownWidth(page);
  await page.keyboard.press('+');
  await page.keyboard.press('+');
  await expect.poll(() => shownWidth(page)).toBeGreaterThan(fitted * 1.3);
  await page.waitForTimeout(400); // the end of the animation
  return shownWidth(page);
}

const DEVICES = [
  ['laptop, mouse', { viewport: { width: 1280, height: 800 }, hasTouch: false }],
  ['phone, touch', { viewport: { width: 390, height: 844 }, hasTouch: true }],
] as const;

for (const [device, use] of DEVICES) {
  test.describe(device, () => {
    test.use(use);
    const touch = use.hasTouch;

    for (const order of ['while the picture is open', 'before the picture is opened'] as const) {
      const show = async (page: Page, h: ShellHarness) => {
        if (order === 'before the picture is opened') {
          await h.sendCritical('Mention in #human-needed', 'Approval link expires in 15 minutes');
          await expect(alerts(page)).toBeVisible();
        }
        await openViewer(page, touch);
        const width = await zoomIn(page);
        if (order === 'while the picture is open') {
          await h.sendCritical('Mention in #human-needed', 'Approval link expires in 15 minutes');
          await expect(alerts(page)).toBeVisible();
        }
        return width;
      };

      test(`an alert that comes ${order}: Dismiss leaves the viewer and its zoom alone`, async ({ page }) => {
        const h = await openChat(page);
        const width = await show(page, h);
        if (process.env.SCREENSHOT_DIR) {
          await page.waitForTimeout(400);
          await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/over-viewer-${touch ? 'phone' : 'laptop'}-${order.split(' ')[0]}.png` });
        }
        await press(page, 'Dismiss', touch);
        await expect(alerts(page)).toHaveCount(0);
        await page.waitForTimeout(300);
        await expect(viewer(page)).toBeVisible();
        expect(await shownWidth(page)).toBe(width);
        await h.waitForRemote('B');
        // The next alert works too.
        await h.sendCritical('Backup failed', 'The disk is full.', { opens: false });
        await press(page, 'Dismiss', touch);
        await expect(alerts(page)).toHaveCount(0);
        await expect(viewer(page)).toBeVisible();
      });

      test(`an alert that comes ${order}: Open closes the viewer and goes to the message`, async ({ page }) => {
        const h = await openChat(page);
        await show(page, h);
        await press(page, 'Open', touch);
        await h.waitForRemote('A');
        await expect(viewer(page)).toBeHidden();
        await expect(alerts(page)).toHaveCount(0);
        await expect(page.locator('#msg-7')).toHaveClass(/highlighted/);
        await expect(page.locator('#msg-7')).toBeInViewport();
      });
    }
  });
}

test('keyboard: Tab reaches the buttons of the alert, Esc closes only the viewer', async ({ page }) => {
  const h = await openChat(page);
  await openViewer(page, false);
  await h.sendCritical('Mention in #human-needed', 'x');
  await expect(alerts(page)).toBeVisible();
  const open = alerts(page).getByRole('button', { name: 'Open' });
  for (let i = 0; i < 12 && !(await open.evaluate((el) => el.matches(':focus'))); i++) await page.keyboard.press('Tab');
  await expect(open).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(viewer(page)).toBeHidden();
  await expect(alerts(page)).toHaveCount(1);
  await h.waitForRemote('B');

  await openViewer(page, false);
  for (let i = 0; i < 12 && !(await open.evaluate((el) => el.matches(':focus'))); i++) await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await h.waitForRemote('A');
  await expect(viewer(page)).toBeHidden();
});

for (const answer of ['Keep editing', 'Discard'] as const) {
  test(`Open asks about unsaved text first: ${answer}`, async ({ page }) => {
    const h = await openChat(page);
    await page.evaluate(() => {
      const host = document.createElement('div');
      host.innerHTML = `
        <void-dialog id="draft"><void-dialog-content><void-dialog-title>Edit</void-dialog-title><textarea aria-label="Draft">typed</textarea></void-dialog-content></void-dialog>
        <void-dialog id="question"><void-dialog-content><void-dialog-title>Discard your text?</void-dialog-title>
          <button id="keep">Keep editing</button><button id="discard">Discard</button></void-dialog-content></void-dialog>`;
      document.querySelector('.synthetic-remote')!.append(host);
      const [draft, question] = ['draft', 'question'].map((id) => document.getElementById(id) as HTMLElement & { open: boolean });
      draft.addEventListener('void-close', (e) => {
        if (e.target !== draft || (e as CustomEvent).detail.reason === 'api') return;
        e.preventDefault();
        question.open = true;
      });
      document.getElementById('keep')!.addEventListener('click', () => { question.open = false; });
      document.getElementById('discard')!.addEventListener('click', () => { question.open = false; draft.open = false; });
      draft.open = true;
    });
    await expect(page.getByRole('textbox', { name: 'Draft' })).toBeVisible();
    await h.sendCritical('Mention in #human-needed', 'x');
    await press(page, 'Open', false);

    await expect(page.locator('#keep')).toBeVisible();
    await page.waitForTimeout(500);
    await h.waitForRemote('B');
    await expect(alerts(page)).toHaveCount(1);

    await page.getByRole('button', { name: answer, exact: true }).click();
    if (answer === 'Discard') {
      await h.waitForRemote('A');
      await expect(alerts(page)).toHaveCount(0);
      await expect(page.getByRole('textbox', { name: 'Draft' })).toBeHidden();
    } else {
      await expect(page.locator('#keep')).toBeHidden();
      await page.waitForTimeout(500);
      await h.waitForRemote('B');
      await expect(alerts(page)).toHaveCount(1);
      await expect(page.getByRole('textbox', { name: 'Draft' })).toHaveValue('typed');
    }
  });
}
