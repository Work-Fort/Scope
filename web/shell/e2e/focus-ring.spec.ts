// SPDX-License-Identifier: Apache-2.0
/**
 * Focus rings are for the keyboard: after a click or a tap on the menu button,
 * the Settings tabs or the About card nothing keeps a ring, also not when the
 * dialog closes and opens again; Tab and arrow keys still show one.
 *
 * `FOCUS_RING_SHOTS=<dir>` saves review screenshots.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { ShellHarness } from './harness';

const SHOTS = process.env.FOCUS_RING_SHOTS;

/**
 * The focused element (through shadow roots) and whether a ring is drawn on it
 * or on a host around it. Reads the painted outline as well as
 * `:focus-visible`, so a plain `:focus` ring counts too.
 */
const focusState = (page: Page) =>
  page.evaluate(() => {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    const focused = el?.closest('[value]')?.getAttribute('value') ?? el?.localName ?? 'none';
    const rings: string[] = [];
    for (let at = el; at && at !== document.body; ) {
      const { outlineStyle, outlineWidth } = getComputedStyle(at);
      if (at.matches(':focus-visible') || (outlineStyle !== 'none' && parseFloat(outlineWidth) > 0)) {
        rings.push(at.localName);
      }
      const root = at.getRootNode();
      at = at.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    }
    return { focused, rings };
  });

const frame = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

/** Lets the focus moves and transitions of an open or close finish. */
async function settle(page: Page): Promise<void> {
  await frame(page);
  // Scroll-driven and endless animations never finish, so they don't count.
  const running = () =>
    document
      .getAnimations()
      .filter((a) => a.timeline === document.timeline && a.effect?.getComputedTiming().endTime !== Infinity)
      .map((a) => (a instanceof CSSTransition ? a.transitionProperty : a.id));
  await expect.poll(() => page.evaluate(running)).toEqual([]);
  await frame(page);
}

async function expectNoRing(page: Page, step: string): Promise<void> {
  await settle(page);
  expect((await focusState(page)).rings, step).toEqual([]);
}

/** The focused control paints an outline a user can see, not only `:focus-visible`. */
async function expectRing(page: Page, control: Locator, step: string): Promise<void> {
  await settle(page);
  const ring = await control.evaluate((host) => {
    let el: Element = host.matches(':focus') ? host : (host.querySelector(':focus') ?? host);
    while (el.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    const { outlineStyle, outlineWidth } = getComputedStyle(el);
    return { visible: el.matches(':focus-visible'), drawn: outlineStyle !== 'none' && parseFloat(outlineWidth) > 0 };
  });
  expect(ring, step).toEqual({ visible: true, drawn: true });
}

const menuButton = (page: Page) => page.getByRole('button', { name: 'Menu', exact: true });
const settings = (page: Page) => page.locator('void-dialog.settings');
const tab = (page: Page, value: string) => settings(page).locator(`void-tabs-trigger[value="${value}"]`);
const menuItem = (page: Page, value: string) => page.locator(`void-dropdown-menu-item[value="${value}"]`);

async function openShell(page: Page): Promise<void> {
  const h = new ShellHarness(page, 'web');
  await h.install();
  await page.goto('/');
  await h.waitForShell();
}

const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${test.info().project.name}-${name}.png` });
};

for (const pointer of ['mouse', 'touch'] as const) {
  test.describe(pointer, () => {
    test.use(pointer === 'touch' ? { viewport: { width: 390, height: 844 }, hasTouch: true } : {});

    const press = (target: Locator) => (pointer === 'touch' ? target.tap() : target.click());

    test('menu, Settings tabs and About card keep no ring', async ({ page }) => {
      await openShell(page);

      await press(menuButton(page));
      await expect(menuItem(page, 'settings')).toBeVisible();
      await expectNoRing(page, 'menu opened');
      await page.mouse.click(200, 500);
      await expect(menuItem(page, 'settings')).toBeHidden();
      await expectNoRing(page, 'menu closed by a press outside');
      await shot(page, `${pointer}-menu-closed`);

      await press(menuButton(page));
      await press(menuItem(page, 'settings'));
      await expect(tab(page, 'general')).toBeVisible();
      await expectNoRing(page, 'Settings opened');
      await press(tab(page, 'theme'));
      await expect(tab(page, 'theme')).toHaveAttribute('aria-selected', 'true');
      await expectNoRing(page, 'Theme tab pressed');
      await shot(page, `${pointer}-theme-tab`);

      await press(settings(page).getByRole('button', { name: 'Close' }));
      await expect(tab(page, 'general')).toBeHidden();
      await expectNoRing(page, 'Settings closed');

      // Reopening starts on General, not on the tab used last.
      await press(menuButton(page));
      await press(menuItem(page, 'settings'));
      await expect(tab(page, 'general')).toHaveAttribute('aria-selected', 'true');
      await expectNoRing(page, 'Settings reopened');
      expect((await focusState(page)).focused).toBe('general');
      await shot(page, `${pointer}-settings-reopened`);
      await press(settings(page).getByRole('button', { name: 'Close' }));
      await expect(tab(page, 'general')).toBeHidden();

      await press(menuButton(page));
      await press(menuItem(page, 'about'));
      await expect(tab(page, 'about')).toHaveAttribute('aria-selected', 'true');
      await expectNoRing(page, 'About opened');
      expect((await focusState(page)).focused).toBe('about');
      await press(settings(page).locator('[data-about="scope-version"]'));
      // The panel around the pressed row takes the focus.
      await expectNoRing(page, 'About card pressed');
      await shot(page, `${pointer}-about-card`);
    });
  });
}

test('keyboard focus still shows the ring', async ({ page }) => {
  await openShell(page);

  // Tab from the top of the page until the menu button has the focus.
  const onMenu = () => menuButton(page).evaluate((el) => el.matches(':focus-within') || !!el.shadowRoot?.activeElement);
  for (let i = 0; i < 10 && !(await onMenu()); i++) await page.keyboard.press('Tab');
  await expectRing(page, menuButton(page), 'menu button');
  await shot(page, 'keyboard-menu-button');

  await page.keyboard.press('Enter');
  await expect(menuItem(page, 'settings')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(tab(page, 'general')).toBeFocused();
  await expectRing(page, tab(page, 'general'), 'first tab');
  await page.keyboard.press('ArrowRight');
  await expect(tab(page, 'notifications')).toBeFocused();
  await expectRing(page, tab(page, 'notifications'), 'next tab');
  await shot(page, 'keyboard-tab');

  await page.keyboard.press('Escape');
  await expect(tab(page, 'general')).toBeHidden();
  await expectRing(page, menuButton(page), 'menu button after Escape');
});
