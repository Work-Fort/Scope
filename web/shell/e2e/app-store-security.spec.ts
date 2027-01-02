// SPDX-License-Identifier: Apache-2.0
/**
 * The security check in the App Store (#workfort-design#1148): each result on an
 * app's page, paused installs, and the notice about an installed app, which
 * stays as it is. `APP_STORE_SCREENSHOTS=<dir>` saves review screenshots.
 */
import { expect, test, type Page } from '@playwright/test';
import { exampleApp } from '../src/lib/app-catalog.fixture';
import { DIGEST, SCANS, advisory, feedOf } from '../src/lib/security-check.fixture';
import { savedJson, saveSettings } from './settings';

const FORT = 'home';
const STORE = 'https://docs.workfort.dev';
const SHOTS = process.env.APP_STORE_SCREENSHOTS;
const CORS = { 'access-control-allow-origin': '*' };

const app = (over: Record<string, unknown> = {}) => ({
  ...exampleApp(), entry_digest: DIGEST.one,
  container: { image: 'ghcr.io/example-org/example-app:0.1.0', platforms: ['linux/amd64'], port: 8080 }, ...over,
});

interface Store {
  apps: unknown[];
  /** Armory's answer about one app; without it there is no such address. */
  current?: unknown;
  advisories?: unknown[];
  records: { id: string; name: string; url: string; label: string }[];
  /** Every change that was asked of the fort. */
  changes: string[];
  /** What the store was asked. */
  asked: string[];
}
const store = (over: Partial<Store>): Store => ({ apps: [], records: [], changes: [], asked: [], ...over });

async function stub(page: Page, s: Store, theme: 'dark' | 'light') {
  await saveSettings(page, { 'wf-theme': theme });
  await page.routeWebSocket(/\/ws\/shell$/, () => {});
  await page.route((u) => u.pathname === '/api/forts', (r) => r.fulfill({ json: [{ name: FORT, local: true }] }));
  await page.route((u) => u.pathname === '/api/notifications', (r) => r.fulfill({ json: { notifications: [], unread: 0 } }));
  await page.route(`${STORE}/**`, (r) => {
    const { pathname, search } = new URL(r.request().url());
    s.asked.push(`${r.request().method()} ${pathname}${search}`);
    if (pathname === '/catalog.json') return r.fulfill({ json: { schema_version: 1, updated_at: '2027-01-02T00:00:00Z', apps: s.apps }, headers: CORS });
    if (pathname === '/advisories.json' && s.advisories) return r.fulfill({ json: feedOf(...s.advisories), headers: CORS });
    if (pathname === '/api/v1/apps/example-app' && s.current) return r.fulfill({ json: { app: { app: s.current } }, headers: CORS });
    return r.fulfill({ status: 404, json: {}, headers: CORS });
  });
  await page.route((u) => u.pathname.startsWith(`/forts/${FORT}/api/`), (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.slice(`/forts/${FORT}/api`.length);
    if (path === '/services') {
      const services = [{ name: 'chat', label: 'Chat' }, ...s.records].map((r) => ({ name: r.name, label: r.label, route: `/${r.name}`, connected: true, ui: true, display: 'nav' }));
      return route.fulfill({ json: { fort: FORT, services, conflicts: [] } });
    }
    if (path === '/session') return route.fulfill({ json: { authenticated: true, role: 'admin' } });
    if (path === '/theme') return route.fulfill({ status: 204 });
    if (path.startsWith('/admin/services')) {
      if (req.method() === 'GET') return route.fulfill({ json: { services: s.records } });
      s.changes.push(`${req.method()} ${path}`);
      const record = { id: 'svc_1', ...req.postDataJSON() };
      s.records.push(record);
      return route.fulfill({ status: 201, json: record });
    }
    return route.fulfill({ status: 404, json: {} });
  });
}

const PAGE = `/forts/${FORT}/apps/example-app`;
const installed = { id: 'svc_1', name: 'example-app', url: 'http://example-app:8080', label: 'Example App' };
const others = [{ id: 'svc_8', name: 'beacon', url: 'http://beacon:8080', label: 'Beacon' }, { id: 'svc_9', name: 'ledger', url: 'http://ledger:8080', label: 'Ledger' }];
const INSTALLS = `workfort:app-store:installs:${FORT}`;
/** What the user's settings have of the install. */
const remember = (page: Page, over: Record<string, unknown> = {}) =>
  saveSettings(page, {
    [INSTALLS]: JSON.stringify([{ service: 'svc_1', catalog: `${STORE}/catalog.json`, id: 'example-app', name: 'example-app', source_id: 'workfort-official', entry_digest: DIGEST.one, label: 'Example App', ...over }]),
  });

for (const theme of ['dark', 'light'] as const) {
  test.describe(theme, () => {
    test.use({ colorScheme: theme });
    const shot = async (page: Page, name: string) => {
      if (!SHOTS) return;
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.mouse.move(0, 0);
      await page.screenshot({ path: `${SHOTS}/${theme}-security-${name}.png`, animations: 'disabled' });
    };

    test('each result on the page of an app', async ({ page }) => {
      const s = store({});
      await stub(page, s, theme);
      for (const [name, scan, text, can] of [
        ['passed', SCANS.passed, 'Passed', true],
        ['notes', SCANS.notes, 'Passed with notes', true],
        ['problem', SCANS.problem, 'Problem found', false],
        ['allowed', SCANS.allowed, 'Allowed with a known problem', true],
        ['unfinished', SCANS.unfinished, 'Check did not finish', true],
        ['unchecked', undefined, 'Not checked yet', true],
      ] as const) {
        s.apps = [app({ security_scan: scan })];
        await page.goto(PAGE);
        await expect(page.locator('[data-security-result]')).toHaveText(text);
        await expect(page.locator('[data-info="checked"]')).toHaveCount(scan ? 1 : 0);
        await expect(page.locator('[data-action="install"]')).toHaveJSProperty('disabled', !can);
        await expect(page.locator('[data-security-warning]')).toHaveCount(name === 'problem' || name === 'allowed' ? 1 : 0);
        await shot(page, name);
        if (name === 'problem') {
          await expect(page.locator('[data-security-warning="paused"]')).toContainText('You can add it when it is fixed.');
          await expect(page.locator('[data-finding="serious"]')).toContainText('Serious. openssl@3.0.1, /usr/lib/libssl.so.3');
          // What to do about it is for somebody who has it.
          await expect(page.locator('[data-security-findings]')).not.toContainText('What you can do');
          await page.setViewportSize({ width: 390, height: 1100 });
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
          expect(await page.locator('.app-store__main').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
          await shot(page, 'problem-phone');
          await page.setViewportSize({ width: 1280, height: 720 });
        }
        if (name === 'allowed') {
          const label = page.locator('[data-info="security"] .app-page__label');
          const text = await label.evaluate((el) => {
            const r = document.createRange();
            r.selectNodeContents(el);
            return { lines: r.getClientRects().length, end: r.getBoundingClientRect().right };
          });
          expect(text.lines, 'the label stays on one line').toBe(1);
          expect(text.end, 'and ends before the result').toBeLessThan((await page.locator('[data-security-result] svg').boundingBox())!.x);
        }
        if (name === 'allowed') await expect(page.locator('[data-security-warning="allowed"]')).toContainText('The vulnerable function is never called.');
      }
    });

    test('TestPausedCatalogInstall: a page that still looks fine installs nothing', async ({ page }) => {
      const s = store({ apps: [app({ security_scan: SCANS.passed })], current: app({ security_scan: SCANS.problem }) });
      await stub(page, s, theme);
      await page.goto(PAGE);
      await expect(page.locator('[data-security-result]')).toHaveText('Passed');
      await page.locator('[data-action="install"]').click();
      const dialog = page.locator('.app-store-dialog');
      await dialog.locator('[data-action="next"]').click();
      await expect(dialog.locator('[data-install-paused]')).toContainText('Adding is paused');
      await expect(dialog.locator('[data-file]')).toHaveCount(0);
      // Only Cancel is left, and the page behind knows it too.
      await expect(dialog.locator('[data-action="next"]')).toHaveJSProperty('disabled', true);
      await expect(page.locator('[data-security-result]')).toHaveText('Problem found');
      await expect(page.locator('.app-page [data-action="install"], header [data-action="install"]').first()).toHaveJSProperty('disabled', true);
      await shot(page, 'paused-dialog');
      await dialog.locator('[data-action="cancel"]').click();
      await expect(dialog).toHaveCount(0);

      // Fixed, and paused again while the window is in its last step: still nothing.
      s.current = app({ security_scan: SCANS.passed });
      await page.reload();
      await page.locator('[data-action="install"]').click();
      for (const action of ['next', 'next']) await dialog.locator(`[data-action="${action}"]`).click();
      await expect(dialog.locator('[data-app-address]')).toBeVisible();
      s.current = app({ security_scan: SCANS.problem });
      await dialog.locator('[data-action="add-app"]').click();
      await expect(dialog.locator('[data-install-paused]')).toBeVisible();
      await expect(dialog.locator('[data-action="add-app"]')).toHaveJSProperty('disabled', true);
      await expect(dialog.locator('[data-action="back"]')).toHaveCount(0);
      await dialog.locator('[data-action="cancel"]').click();
      expect(s.changes).toEqual([]);

      // With an exception of the store it can be added, and what was added is kept.
      s.current = app({ security_scan: SCANS.allowed });
      await page.reload();
      await page.locator('[data-action="install"]').click();
      for (const action of ['next', 'next']) await dialog.locator(`[data-action="${action}"]`).click();
      await dialog.locator('[data-action="add-app"]').click();
      await expect(page.locator('[data-installed="svc_1"]')).toBeVisible();
      expect(s.changes).toEqual(['POST /admin/services']);
      await expect.poll(() => savedJson(page, INSTALLS)).toMatchObject([{ source_id: 'workfort-official', id: 'example-app', entry_digest: DIGEST.one }]);
    });

    test('TestAdvisoryLocalMatchNoInventory: an installed app gets a notice without opening the App Store', async ({ page }) => {
      const s = store({ apps: [app({ security_scan: SCANS.problem })], advisories: [advisory()], records: [...others, installed] });
      await stub(page, s, theme);
      await remember(page);
      await page.goto(`/forts/${FORT}/status`);
      await expect(page.locator('.notification-badge')).toHaveText('1');
      // One public file, and nothing about what is installed.
      expect(new Set(s.asked)).toEqual(new Set(['GET /advisories.json']));
      await page.goto(`/forts/${FORT}/apps?installed=`);
      await expect(page.locator('[data-security-badge]')).toHaveText('Problem found');
      await expect(page.locator('void-row[data-installed]').first()).toHaveAttribute('data-installed', 'svc_1');
      await shot(page, 'installed');
      await page.locator('.notification-bell').click();
      const notice = page.locator('.notification-item');
      await expect(notice).toHaveCount(1);
      await expect(notice).toContainText('Serious problem in Example App');
      await expect(notice).toContainText('App Store');
      await page.waitForTimeout(300);
      await shot(page, 'notice');
      await notice.locator('.notification-item__main').click();
      await expect(page).toHaveURL(new RegExp(`${PAGE}\\?source=workfort-official$`));
      await expect(page.locator('[data-security-warning="installed"]')).toContainText('Nothing was removed or turned off there');
      await expect(page.locator('[data-finding="serious"]')).toContainText('What you can do: Update openssl to 3.0.7 or later.');
      await expect(page.locator('header [data-app-installed]')).toBeVisible();
      await expect(page.locator('.notification-badge')).toHaveCount(0);
      await shot(page, 'problem-installed');
      // The server has it now: the notice stays read on a new page, in any browser.
      await expect.poll(() => savedJson(page, `workfort:app-store:advisories:${FORT}`)).toMatchObject([{ read: true }]);
      await page.reload();
      await expect(page.locator('[data-security-warning="installed"]')).toBeVisible();
      await page.locator('.notification-bell').click();
      await expect(page.locator('.notification-item')).toHaveCount(1);
      await expect(page.locator('.notification-badge')).toHaveCount(0);
      expect(s.changes).toEqual([]);
      expect(s.records).toHaveLength(3);
    });

    test('an installed release that the store replaced or no longer lists', async ({ page }) => {
      const s = store({ apps: [app({ version: '0.2.0', entry_digest: DIGEST.two, security_scan: SCANS.passed })], advisories: [advisory()], records: [installed] });
      await stub(page, s, theme);
      await remember(page);
      await page.goto(PAGE);
      await expect(page.locator('[data-security-warning="other-version"]')).toContainText('Serious problem in Example App');
      await expect(page.locator('[data-security-result]')).toHaveText('Passed');
      await expect(page.locator('[data-action="install"]')).toHaveJSProperty('disabled', false);
      await shot(page, 'older-release');
      s.apps = [];
      await page.reload();
      await expect(page.locator('[data-security-warning="other-version"]')).toBeVisible();
      await expect(page.locator('[data-app-unknown]')).toHaveCount(0);
      expect(s.changes).toEqual([]);
    });

    test('an install of unknown release is neither warned about nor called safe', async ({ page }) => {
      const s = store({ apps: [app({ security_scan: SCANS.problem })], advisories: [advisory()], records: [installed] });
      await stub(page, s, theme);
      await remember(page, { entry_digest: undefined, source_id: undefined });
      await page.goto(`/forts/${FORT}/apps?installed=`);
      await expect(page.locator('[data-installed="svc_1"]')).toBeVisible();
      await expect(page.locator('[data-security-badge], .notification-badge')).toHaveCount(0);
      await expect(page.locator('[data-installed="svc_1"]')).not.toContainText('Passed');
      await page.goto(PAGE);
      await expect(page.locator('[data-security-warning="paused"]')).toBeVisible();
    });
  });
}
