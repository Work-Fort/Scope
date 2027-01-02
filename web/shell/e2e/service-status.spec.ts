// SPDX-License-Identifier: Apache-2.0
/**
 * The Service Status page: what it says about each service's UI, and the page's typefaces.
 *
 * Set `SCREENSHOT_DIR` to also save the page in both colour schemes.
 */
import { expect, test, type Page } from '@playwright/test';
import { FORT, ShellHarness } from './harness';

const SERVICES = [
  { name: 'flow', label: 'Flow', route: '/flow', connected: true, ui: true, display: 'nav' },
  { name: 'hive', label: 'Hive', route: '/hive', connected: false, ui: true, display: 'nav' },
  { name: 'nexus', label: 'Nexus', route: '/nexus', connected: true, ui: false, display: 'nav' },
];

async function open(page: Page, services: unknown[] = SERVICES) {
  const h = new ShellHarness(page, 'web');
  await h.install();
  h.serviceEntries = () => services;
  await page.goto(`/forts/${FORT}/status`);
  await h.waitForShell();
  await expect(page.locator('.service-status__table tbody tr')).toHaveCount(services.length);
}

for (const scheme of ['light', 'dark'] as const) {
  test(`only a connected service's UI is Available, in green (${scheme})`, async ({ page }) => {
    await page.addInitScript((t) => localStorage.setItem('wf-theme', t), scheme);
    await open(page);
    const state = (label: string) => page.locator('.service-status__table tbody tr', { hasText: label }).locator('td').nth(2).locator('void-state');
    for (const [label, text, color] of [['Flow', 'Available', 'success'], ['Hive', 'Unavailable', 'default'], ['Nexus', 'No UI', 'default']]) {
      await expect(state(label)).toHaveText(text);
      await expect(state(label)).toHaveAttribute('color', color);
    }
    if (process.env.SCREENSHOT_DIR) {
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/service-status-${scheme}-${test.info().project.name}.png` });
    }
  });
}

test("routes use the theme's typeface for code, which the shell brings along", async ({ page }) => {
  await open(page);
  const routes = page.locator('.service-status__table td code');
  await expect(routes).toHaveText(SERVICES.map((s) => s.route));
  const fonts = await routes.evaluateAll((els) => {
    const probe = document.createElement('span');
    probe.style.fontFamily = 'var(--void-font-mono)';
    document.body.append(probe);
    const mono = getComputedStyle(probe).fontFamily;
    probe.remove();
    return { mono, used: [...new Set(els.map((el) => getComputedStyle(el).fontFamily))] };
  });
  expect(fonts.mono).toMatch(/^["']?JetBrains Mono["']?,/);
  expect(fonts.used).toEqual([fonts.mono]);
  // A face of the page's own has loaded: it doesn't matter what the device has installed.
  await expect.poll(() => page.evaluate(() => [...document.fonts].some((f) => /^["']?JetBrains Mono["']?$/.test(f.family) && f.status === 'loaded'))).toBe(true);
});

test('the unencrypted connection alert has a yellow warning triangle left of its text', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => localStorage.setItem('wf-theme', 'dark'));
  await open(page, SERVICES.map((s) => ({ ...s, base_url: `http://${s.name}.example` })));
  const alert = page.locator('[data-unencrypted-services]');
  const icon = alert.locator('svg');
  await expect(icon).toBeVisible();
  await expect(icon).toHaveAttribute('aria-hidden', 'true');
  // Voidable's own sign would be a second one.
  expect(await alert.evaluate((el) => getComputedStyle(el, '::before').content)).toBe('none');
  await page.evaluate(() => document.fonts.ready);

  const colors = await icon.evaluate((el) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--void-color-caution)';
    el.parentElement!.append(probe);
    const caution = getComputedStyle(probe).color;
    probe.remove();
    return { caution, stroke: getComputedStyle(el).stroke };
  });
  expect(colors.stroke).toBe(colors.caution);

  const [i, title, description] = await Promise.all(
    [icon, alert.locator('void-alert-title'), alert.locator('void-alert-description')].map(async (l) => (await l.boundingBox())!),
  );
  expect(i.width).toBeCloseTo(20, 0);
  expect(i.height).toBeCloseTo(20, 0);
  expect(Math.abs(title.x - (i.x + i.width) - 12)).toBeLessThanOrEqual(1);
  expect(Math.abs(i.y + i.height / 2 - (title.y + title.height / 2))).toBeLessThanOrEqual(1);
  expect(Math.abs(description.x - title.x)).toBeLessThanOrEqual(0.5);
  expect(description.y).toBeGreaterThanOrEqual(title.y + title.height);

  if (process.env.SCREENSHOT_DIR) {
    await page.screenshot({ path: `${process.env.SCREENSHOT_DIR}/service-status-unencrypted-dark-${test.info().project.name}.png` });
  }
});

test("text uses the theme's typeface, which the shell brings along", async ({ page }) => {
  await open(page);
  const fonts = await page.locator('.service-status__table').evaluate((el) => {
    const probe = document.createElement('span');
    probe.style.fontFamily = 'var(--void-font-sans)';
    document.body.append(probe);
    const sans = getComputedStyle(probe).fontFamily;
    probe.remove();
    return { sans, used: getComputedStyle(el).fontFamily };
  });
  expect(fonts.sans).toMatch(/^["']?Inter["']?,/);
  expect(fonts.used).toBe(fonts.sans);
  // As above: one of the page's own faces, not the device's.
  await expect.poll(() => page.evaluate(() => [...document.fonts].some((f) => /^["']?Inter["']?$/.test(f.family) && f.status === 'loaded'))).toBe(true);
});
