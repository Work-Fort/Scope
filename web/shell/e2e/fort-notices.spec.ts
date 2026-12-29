// SPDX-License-Identifier: Apache-2.0
/**
 * The two opt-in switches of a fort: asked once after the first account is made,
 * and in Settings > Forts. `FORT_NOTICES_SHOTS=<dir>` saves review screenshots.
 */
import { expect, test, type Page } from '@playwright/test';
import { CHAT_PATH, FORT, ShellHarness } from './harness';
import { FakeNotices, NOTICES_ON, TELEMETRY_SENT } from '../src/lib/fort-notices.fixture';

const SHOTS = process.env.FORT_NOTICES_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${test.info().project.name}-${name}.png`, fullPage: true });
};

async function start(page: Page, { role = 'admin', setup = false, scheme = 'dark', others = [] as Record<string, unknown>[] } = {}) {
  const h = new ShellHarness(page, 'web');
  h.otherForts = others;
  const pylon = new FakeNotices();
  await page.addInitScript((theme) => localStorage.setItem('wf-theme', theme), scheme);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await h.install();
  const api = `/forts/${FORT}/api`;
  let inSetup = setup;
  if (setup) {
    const entries = h.serviceEntries.bind(h);
    h.serviceEntries = () => [
      { name: 'auth', label: 'Auth', route: '/auth', connected: true, ui: false, setup_mode: inSetup },
      ...entries(),
    ];
  }
  await page.route((url) => url.pathname === `${api}/session`, (route) => route.fulfill({ json: { authenticated: !inSetup, role } }));
  await page.route((url) => url.pathname.startsWith(`${api}/auth/v1/sign-`), (route) => {
    if (route.request().url().includes('sign-in')) inSetup = false;
    return route.fulfill({ json: {} });
  });
  await page.route((url) => url.pathname.startsWith(`${api}/admin/`), (route) => {
    const request = route.request();
    if (role !== 'admin') return route.fulfill({ status: 403, json: { error: 'operators only' } });
    return route.fulfill({ json: pylon.answer(request.method(), new URL(request.url()).pathname, request.postData()) });
  });
  await page.goto(CHAT_PATH);
  return { h, pylon };
}

async function openSettings(page: Page) {
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  await page.locator('void-dropdown-menu-item[value="settings"]').click();
  await expect(page.locator('void-tabs-trigger[value="general"]')).toBeVisible();
}

async function openForts(page: Page) {
  await openSettings(page);
  await page.locator('void-tabs-trigger[value="forts"]').click();
}
const report = (page: Page, name: string) => page.locator(`[data-report="${name}"]`).getByRole('dialog');
const openReport = async (page: Page, name: string) => {
  await page.locator(`[data-open-report="${name}"]`).click();
  await expect(report(page, name)).toBeVisible();
};
const closeReport = async (page: Page, name: string) => {
  await report(page, name).getByRole('button', { name: 'Close' }).click();
  await expect(report(page, name)).toBeHidden();
};

const usage = (page: Page) => page.locator('[data-fort-notice="usage"] void-switch');
const updates = (page: Page) => page.locator('[data-fort-notice="updates"] void-switch');
const checked = (page: Page) => Promise.all([updates(page), usage(page)].map((s) => s.evaluate((el: any) => el.checked)));

for (const scheme of ['dark', 'light']) test(`asks once after the first account is made, with both off, ${scheme}`, async ({ page }) => {
  const { h, pylon } = await start(page, { setup: true, scheme });
  for (const [name, value] of [['email', 'a@example.com'], ['username', 'a'], ['password', 'pw'], ['confirmPassword', 'pw']]) {
    await page.locator(`void-input[name="${name}"] input`).fill(value!);
  }
  await page.getByRole('button', { name: 'Create Account' }).click();
  await expect(page.locator('[data-fort-notice-setup]')).toBeVisible();
  expect(await checked(page)).toEqual([false, false]);
  await expect(page.locator('pre')).toBeHidden();
  await shot(page, `setup-off-${scheme}`);
  await openReport(page, 'preview');
  await expect(page.locator('[data-report="preview"]')).toContainText('Example values');
  await expect(page.locator('pre')).toBeHidden();
  await shot(page, `what-gets-sent-${scheme}`);
  await page.getByRole('button', { name: 'Show me the data' }).click();
  await expect(page.locator('pre')).toBeVisible();
  await expect(page.locator('void-code pre span[class]').first()).toBeVisible(); // coloured
  await shot(page, `what-gets-sent-data-${scheme}`);
  await closeReport(page, 'preview');

  await usage(page).click();
  await expect(page.locator('[data-usage="last"]')).toHaveText('Nothing sent yet.');
  expect(await checked(page)).toEqual([false, true]);
  expect(pylon.patches.map((p) => p.body)).toEqual([{
    enabled: true, consent_version: 1, expected_destination_revision: TELEMETRY_SENT.settings.destination_revision,
  }]);
  await shot(page, `setup-on-${scheme}`);

  // In a short window the page scrolls to the button.
  await page.setViewportSize({ width: 390, height: 300 });
  const next = page.getByRole('button', { name: 'Continue' });
  await expect(next).not.toBeInViewport();
  await page.locator('[data-fort-notice-setup]').hover();
  await page.mouse.wheel(0, 5000);
  await expect(next).toBeInViewport({ ratio: 1 });
  await shot(page, `setup-short-${scheme}`);
  await next.click();
  await h.waitForShell();
  await page.reload();
  await h.waitForShell();
  await expect(page.locator('[data-fort-notice-setup]')).toHaveCount(0);
});

for (const scheme of ['dark', 'light']) {
  test(`an admin reads and changes both in Settings, ${scheme}`, async ({ page }) => {
    const { h, pylon } = await start(page, { scheme });
    pylon.telemetry = TELEMETRY_SENT;
    pylon.notices = NOTICES_ON;
    await h.waitForShell();
    await openForts(page);
    await expect(usage(page)).toBeVisible();
    expect(await checked(page)).toEqual([true, true]);
    // One fort: its name isn't repeated, and its row has one line below the name.
    await expect(page.locator('[data-fort-notice-settings] h3')).toHaveText('Updates & usage');
    await expect(page.locator(`[data-fort="${FORT}"] [data-void-type="caption"]`)).toHaveText(['Connected']);
    await shot(page, `settings-on-${scheme}`);
    const body = page.locator('void-dialog.settings void-dialog-body');
    expect(await body.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    await openReport(page, 'last-sent');
    await expect(page.locator('[data-report="last-sent"]')).toContainText('Random Fort ID');
    await shot(page, `last-report-${scheme}`);
    await closeReport(page, 'last-sent');
    // Settings stays open behind it.
    await expect(usage(page)).toBeVisible();

    await usage(page).click();
    await expect(page.locator('[data-usage="last"]')).toHaveCount(0);
    expect(await checked(page)).toEqual([true, false]);
    await updates(page).click();
    await expect(page.locator('[data-update-notices]')).toHaveCount(0);
    expect(pylon.patches.map((p) => p.body)).toEqual([{ enabled: false }, { update_notices_enabled: false }]);
    await shot(page, `settings-off-${scheme}`);
  });
}

test('fits a narrow window', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  const { h, pylon } = await start(page, { others: [{ name: 'acme', label: 'Acme', local: false }] });
  pylon.telemetry = { settings: { ...TELEMETRY_SENT.settings, preview: { ...TELEMETRY_SENT.settings.preview, added: 'long '.repeat(20) } } };
  await h.waitForShell();
  await openForts(page);
  await expect(usage(page)).toBeVisible();
  const body = page.locator('void-dialog.settings void-dialog-body');
  expect(await body.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  await expect(page.locator('[data-fort-notice-settings] h3')).toHaveText(/^Updates & usage · \S/);
  await usage(page).scrollIntoViewIfNeeded();
  await shot(page, 'settings-narrow');
  await openReport(page, 'preview');
  await shot(page, 'what-gets-sent-narrow');
  await page.getByRole('button', { name: 'Show me the data' }).click();
  await expect(page.locator('void-code pre span[class]').first()).toBeVisible();
  // The long line scrolls in the code box: neither the dialog nor the page gets wider.
  const wider = (selector: string) => page.locator(selector).evaluate((el) => el.scrollWidth - el.clientWidth);
  const pre = page.locator('[data-report="preview"] pre');
  expect(await wider('[data-report="preview"] pre')).toBeGreaterThan(0);
  await pre.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
  expect(await pre.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  expect(await wider('[data-report="preview"] void-dialog-body')).toBeLessThanOrEqual(0);
  expect(await wider('html')).toBeLessThanOrEqual(0);
  // The theme's font for code, in every part of it.
  const fonts = await page.locator('[data-report="preview"] void-code').evaluate((el) => {
    const probe = document.createElement('span');
    probe.style.fontFamily = 'var(--void-font-mono)';
    el.append(probe);
    const mono = getComputedStyle(probe).fontFamily;
    probe.remove();
    return { mono, used: [...new Set([...el.querySelectorAll('pre, code, code *')].map((n) => getComputedStyle(n).fontFamily))] };
  });
  expect(fonts.mono).toContain('monospace');
  expect(fonts.used).toEqual([fonts.mono]);
  await pre.evaluate((el) => { el.scrollLeft = 0; });
  await pre.scrollIntoViewIfNeeded();
  await shot(page, 'what-gets-sent-data-narrow');
});

test('shows nothing to someone who is not an admin', async ({ page }) => {
  const { h } = await start(page, { role: 'user' });
  await h.waitForShell();
  await openForts(page);
  await expect(page.locator(`[data-fort="${FORT}"]`)).toBeVisible();
  await expect(page.locator('[data-fort-notice-settings]')).toHaveCount(0);
});
