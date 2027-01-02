// SPDX-License-Identifier: Apache-2.0
/**
 * The Storage page in a real browser. `STORAGE_SHOTS=<dir>` saves review
 * screenshots. No service publishes an allowance yet, so the states of the
 * warnings are shown with `StorageView` itself, given made-up allowances.
 */
import { expect, test, type Page } from '@playwright/test';
import type { JsonValue } from '@bufbuild/protobuf';
import { allEntries, complete, partial, partialEntries, secondPage } from '../src/storage/storage.fixture';
import { saveSettings } from './settings';

const SHOTS = process.env.STORAGE_SHOTS;
const FORT = 'home';
const PATH = `/forts/${FORT}/storage`;
const SIZES = { desktop: { width: 1280, height: 1000 }, phone: { width: 390, height: 844 } };

async function stub(page: Page, theme: string, services: unknown[], answers: Record<string, JsonValue>): Promise<string[]> {
  const writes: string[] = [];
  await saveSettings(page, { 'wf-theme': theme });
  await page.routeWebSocket(/\/ws\/shell$/, () => {});
  await page.route((u) => u.pathname === '/api/forts', (r) => r.fulfill({ json: [{ name: FORT, local: true }] }));
  await page.route((u) => u.pathname === '/api/notifications', (r) => r.fulfill({ json: { notifications: [], unread: 0 } }));
  await page.route((u) => u.pathname.startsWith(`/forts/${FORT}/api/`), (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.slice(`/forts/${FORT}/api/`.length);
    if (route.request().method() !== 'GET') writes.push(`${route.request().method()} ${path}`);
    if (path === 'services') return route.fulfill({ json: { fort: FORT, conflicts: [], services } });
    if (path === 'session') return route.fulfill({ json: { authenticated: true, role: 'user' } });
    const service = /^([^/]+)\/v1\/storage\/usage$/.exec(path)?.[1];
    const body = service && (url.searchParams.has('page_token') ? secondPage() : answers[service]);
    return body ? route.fulfill({ json: body }) : route.fulfill({ status: 404, body: 'not stubbed' });
  });
  return writes;
}

const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.waitForTimeout(300);
  // The page scrolls inside the shell: make the window as tall as its content.
  const size = page.viewportSize()!;
  const more = await page.locator('.storage-page').evaluate((e) => e.scrollHeight - e.clientHeight);
  await page.setViewportSize({ ...size, height: size.height + more });
  await page.screenshot({ path: `${SHOTS}/${test.info().project.name}/${name}.png` });
  await page.setViewportSize(size);
};
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth
  && [...document.querySelectorAll('.storage-page')].every((e) => e.scrollWidth <= e.clientWidth));

for (const theme of ['dark', 'light']) {
  for (const [name, size] of Object.entries(SIZES)) {
    test(`complete, and without an allowance (${theme}, ${name})`, async ({ page }) => {
      await page.setViewportSize(size);
      const writes = await stub(page, theme, allEntries(), complete());
      await page.goto(PATH);
      await expect(page.locator('[data-metric="live"]')).toContainText('34 GB');
      await expect(page.locator('[data-allowance]')).toHaveText('No storage allowance is configured for this Fort.');
      await expect(page.locator('[data-incomplete], [data-quota]')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Open Images' })).toBeVisible();
      expect(await noSideways(page)).toBe(true);
      await shot(page, `complete-${theme}-${name}`);
      expect(writes).toEqual([]);
    });

    test(`incomplete names the services (${theme}, ${name})`, async ({ page }) => {
      await page.setViewportSize(size);
      await stub(page, theme, partialEntries(), partial());
      await page.goto(PATH);
      await expect(page.locator('[data-incomplete-badge]')).toBeVisible();
      await expect(page.locator('[data-gap]')).toHaveText([
        /Notes is still counting/, /Jobs can’t be reached/,
      ]);
      await expect(page.locator('[data-silent]')).toContainText('Code and Apps don’t report storage.');
      await expect(page.locator('[data-storage-service="jobs"]')).toContainText('Unknown');
      await expect(page.locator('.storage-page')).not.toContainText(/\b0 B\b.*Jobs/);
      expect(await noSideways(page)).toBe(true);
      await shot(page, `incomplete-${theme}-${name}`);
    });

    for (const [level, allowance, text] of [['ok', 50, '68%'], ['warning', 42, '80%'], ['critical', 35, '97%']] as const) {
      test(`${level} against an allowance (${theme}, ${name})`, async ({ page }) => {
        await page.setViewportSize(size);
        await stub(page, theme, allEntries(), complete());
        await page.goto(PATH);
        await expect(page.locator('[data-metric="live"]')).toContainText('34 GB');
        await page.evaluate(async ([fort, gb, services]) => {
          const [view, api, fixture] = await Promise.all(['page.tsx', 'api.ts', 'mount.fixture.tsx'].map((f) => import(`/src/storage/${f}`)));
          const answers = await api.loadUsage(fort, services);
          fixture.mountView(view.StorageView, document.querySelector('.storage-page > void-page'), fort, answers, BigInt(gb as number) * 1_000_000_000n);
        }, [FORT, allowance, allEntries()] as const);
        await expect(page.locator('[data-allowance]')).toContainText(`${text} of the allowance of ${allowance} GB`);
        await expect(page.locator('[data-quota]')).toHaveCount(level === 'ok' ? 0 : 1);
        if (level !== 'ok') await expect(page.locator(`[data-quota="${level}"]`)).toHaveAttribute('role', 'alert');
        await expect(page.getByRole('progressbar', { name: 'Live usage against the allowance' })).toBeVisible();
        expect(await noSideways(page)).toBe(true);
        await shot(page, `${level}-${theme}-${name}`);
      });
    }
  }
}

test('from the launcher to a service, with more entries on request', async ({ page }) => {
  await page.setViewportSize(SIZES.desktop);
  await stub(page, 'dark', allEntries(), complete());
  await page.goto(`/forts/${FORT}/status`);
  await page.getByRole('button', { name: /Open app launcher/ }).click();
  await page.locator('[data-action="storage"]').click();
  await expect(page).toHaveURL(new RegExp(`${PATH}$`));
  const rows = page.locator('[data-buckets="files"] tbody tr');
  await expect(rows).toHaveCount(10);
  await page.getByRole('button', { name: 'Show more of Files' }).click();
  await expect(rows).toHaveCount(13);
  await page.getByRole('button', { name: 'Open Images' }).click();
  await expect(page).toHaveURL(new RegExp(`/forts/${FORT}/images$`));
});
