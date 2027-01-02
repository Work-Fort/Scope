// SPDX-License-Identifier: Apache-2.0
/**
 * App Store (Phase A) in a real browser: the catalog.json v1 browser, the
 * custom app form (probe + register with `?wait=true`), the registered apps
 * list and the non-operator (403) read-only view, in both colour schemes.
 * Set `APP_STORE_SCREENSHOTS=<dir>` to save review screenshots.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { expectSecretNotInMarkup } from './secret-markup';
import { saveSettings } from './settings';

const FORT = 'home';
const CATALOG = 'https://docs.workfort.dev/catalog.json';
const SHOTS = process.env.APP_STORE_SCREENSHOTS;

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" rx="8" fill="#5b7cfa"/><path d="M12 28V12h6l4 8 4-8h2v16h-4v-8l-3 6h-2l-3-6v8z" fill="#fff"/></svg>`;

const app = (over: Record<string, unknown> = {}) => ({
  id: 'example-app',
  name: 'example-app',
  label: 'Example App',
  version: '0.1.0',
  tagline: 'Sample third-party WorkFort MFE app',
  description: 'Demonstrates pinned OCI images, data + bind mounts, OIDC placeholders, and generated secrets.',
  category: 'productivity',
  author: { name: 'Example Org', url: 'https://example.org' },
  license: 'Apache-2.0',
  icon_url: 'https://apps.example.org/icon.svg',
  min_voidable_ui: '0.37.0',
  container: {
    image: 'ghcr.io/example-org/example-app:0.1.0',
    platforms: ['linux/amd64', 'linux/arm64'],
    port: 8080,
    volumes: [
      { name: 'data', mount_path: '/data', kind: 'data', description: 'Persistent application state' },
      { name: 'library', mount_path: '/library', kind: 'bind', read_only: true, required: true, description: 'Host directory containing read-only source files' },
    ],
    env: [
      { name: 'OIDC_ISSUER', required: true, default: '${WORKFORT_OIDC_ISSUER}', description: 'Fort OIDC issuer URL' },
      { name: 'OIDC_AUDIENCE', required: true, default: '${WORKFORT_OIDC_AUDIENCE}', description: 'Expected JWT audience' },
      { name: 'OIDC_JWKS_URL', required: true, default: '${WORKFORT_OIDC_JWKS_URL}', description: 'OIDC JWKS endpoint URL' },
      { name: 'MEDIA_SIGNING_KEY', required: true, secret: true, generate: 'random32', description: 'HMAC key for signed media URLs' },
    ],
  },
  ...over,
});

const CATALOG_APPS = [
  app(),
  app({ id: 'beacon', name: 'beacon', label: 'Beacon', category: 'operations', tagline: 'Uptime checks for fort services', icon_url: undefined }),
  app({ id: 'ledger', name: 'ledger', label: 'Ledger', category: 'productivity', tagline: 'Shared team budgets', min_scope_version: '9.0.0', icon_url: undefined }),
];

/** The approved design's catalog (its icons' glyphs are the shell's own, `service-icon.tsx`). */
const GLYPHS: Record<string, [color: string, glyph: string]> = {
  sharkfin: ['#0e7490', '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>'],
  flow: ['#6d28d9', '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><path d="M6.5 10v5a2.5 2.5 0 0 0 2.5 2.5h5"/>'],
  hive: ['#b45309', '<path d="M12 2.5 20 7v10l-8 4.5L4 17V7z"/><circle cx="12" cy="12" r="2.2"/>'],
  combine: ['#be123c', '<circle cx="7" cy="18" r="2"/><circle cx="7" cy="6" r="2"/><circle cx="17" cy="6" r="2"/><path d="M7 8v8M7 12h8a2 2 0 0 0 2-2V8"/>'],
  nexus: ['#1d4ed8', '<rect x="3" y="4" width="18" height="7" rx="1.5"/><rect x="3" y="13" width="18" height="7" rx="1.5"/><path d="M7 7.5h.01M7 16.5h.01"/>'],
  uplink: ['#4338ca', '<rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>'],
  starport: ['#a21caf', '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09zM12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2zM9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>'],
  replicator: ['#047857', '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9zM12 12l8-4.5M12 12v9M12 12 4 7.5"/>'],
};
const iconOf = (name: string) => {
  const [color, glyph] = GLYPHS[name]!;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 52 52"><rect width="52" height="52" fill="${color}"/><g transform="translate(14 14)" fill="none" stroke="#fff" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${glyph}</g></svg>`;
};
const workfort = (name: string, version: string, tagline: string, category: string, tags: string[]) =>
  app({
    id: name, name, label: name[0]!.toUpperCase() + name.slice(1), version, tagline, category, tags,
    author: { name: 'WorkFort' }, icon_url: `https://apps.example.org/workfort/${name}.svg`,
  });
const WORKFORT_APPS = [
  workfort('sharkfin', '0.104.0', 'Channels and direct messages for people and agents', 'communication', ['chat', 'agents', 'files', 'search']),
  workfort('flow', '0.181.1', 'Work items, pipelines and approvals', 'productivity', ['agents', 'workflow', 'approvals']),
  workfort('hive', '0.92.0', 'Teams, projects, roles and shared memory', 'administration', ['agents', 'teams', 'memory']),
  workfort('combine', '0.88.0', 'Git hosting, pull requests and releases', 'development', ['git', 'releases']),
  workfort('nexus', '0.120.0', 'Sandboxed jobs, virtual machines and drives', 'infrastructure', ['agents', 'jobs', 'storage']),
  workfort('uplink', '0.21.0', 'Email, webmail and inboxes for agents', 'communication', ['email', 'agents']),
  workfort('starport', '0.16.0', 'Run your own apps with managed Postgres', 'infrastructure', ['postgres', 'hosting']),
  workfort('replicator', '0.12.0', 'Shared 3D printer queue and live status', 'operations', ['3d-printing']),
];

interface Fort {
  operator: boolean;
  apps: unknown[];
  records: { id: string; name: string; url: string; label: string }[];
  posts: { url: string; body: unknown }[];
  /** The catalog can't be reached. */
  offline?: boolean;
  /** Pylon's list of app sources; a Pylon without it answers 404. */
  sources?: { id: string; name: string; url: string }[];
  /** Whether Pylon lets this person change the sources. */
  sourcesEditable?: boolean;
  /** The session's role; by default `admin` for an operator, else `user`. */
  role?: string;
}

async function stub(page: Page, fort: Fort, theme: 'dark' | 'light') {
  await saveSettings(page, { 'wf-theme': theme });
  await page.routeWebSocket(/\/ws\/shell$/, () => {});
  await page.route((u) => u.pathname === '/api/forts', (r) => r.fulfill({ json: [{ name: FORT, local: true }] }));
  await page.route((u) => u.pathname === '/api/notifications', (r) => r.fulfill({ json: { notifications: [], unread: 0 } }));
  await page.route(CATALOG, (r) =>
    fort.offline ? r.abort() : r.fulfill({ json: { schema_version: 1, updated_at: '2026-12-18T06:20:00Z', apps: fort.apps }, headers: { 'access-control-allow-origin': '*' } }),
  );
  // A source that has only files.
  await page.route(/^https:\/\/docs\.workfort\.dev\/(api\/|advisories\.json)/, (r) => r.fulfill({ status: 404 }));
  await page.route('https://apps.example.org/icon.svg', (r) => r.fulfill({ body: ICON, contentType: 'image/svg+xml' }));
  await page.route('https://apps.example.org/workfort/*.svg', (r) =>
    r.fulfill({ body: iconOf(new URL(r.request().url()).pathname.split('/').pop()!.replace('.svg', '')), contentType: 'image/svg+xml' }),
  );
  await page.route(
    (u) => u.pathname.startsWith(`/forts/${FORT}/api/`),
    async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      const path = url.pathname.slice(`/forts/${FORT}/api`.length);
      if (path === '/services') {
        return route.fulfill({
          json: {
            fort: FORT,
            services: [
              { name: 'chat', label: 'Chat', route: '/chat', connected: true, ui: true, display: 'nav' },
              ...fort.records.map((r) => ({ name: r.name, label: r.label, route: `/${r.name}`, connected: true, ui: true, display: 'nav' })),
            ],
            conflicts: [],
          },
        });
      }
      if (path === '/session') return route.fulfill({ json: { authenticated: true, role: fort.role ?? (fort.operator ? 'admin' : 'user') } });
      if (path === '/theme') return route.fulfill({ status: 204 });
      if (path === '/token-settings') return route.fulfill({ json: { issuer_url: 'https://fort.example', jwks_url: 'https://fort.example/jwks.json' } });
      if (fort.sources && path === '/catalog-sources') return route.fulfill({ json: { catalog_sources: fort.sources } });
      if (fort.sources && path.startsWith('/admin/catalog-sources')) {
        if (!fort.sourcesEditable) return route.fulfill({ status: 403, json: { error: 'operator role required' } });
        if (req.method() === 'GET') return route.fulfill({ json: { catalog_sources: fort.sources } });
        const id = path.split('/')[3];
        const body = req.postDataJSON();
        fort.posts.push({ url: `${req.method()} ${url.pathname}`, body });
        if (req.method() === 'POST') {
          fort.sources.push({ id: `src_${fort.sources.length}`, ...body });
          return route.fulfill({ status: 201, json: fort.sources.at(-1) });
        }
        if (req.method() === 'PATCH') return route.fulfill({ json: Object.assign(fort.sources.find((x) => x.id === id)!, body) });
        fort.sources = fort.sources.filter((x) => x.id !== id);
        return route.fulfill({ status: 204 });
      }
      if (path.startsWith('/admin/services')) {
        if (!fort.operator) return route.fulfill({ status: 403, json: { error: 'operator role required' } });
        if (path === '/admin/services/probe') {
          return route.fulfill({
            json: {
              probe_url: 'http://wiki.lan:3000/ui/health',
              connected: true,
              ui: true,
              status_code: 200,
              manifest: { name: 'wiki', label: 'Wiki', route: '/wiki', display: 'nav' },
            },
          });
        }
        if (path === '/admin/services' && req.method() === 'GET') return route.fulfill({ json: { services: fort.records } });
        if (path === '/admin/services' && req.method() === 'POST') {
          const body = req.postDataJSON();
          fort.posts.push({ url: url.pathname + url.search, body });
          const rec = { id: `svc_${fort.records.length}`, ...body };
          fort.records.push(rec);
          return route.fulfill({ status: 201, json: rec });
        }
        if (req.method() === 'DELETE') {
          fort.records = fort.records.filter((r) => path !== `/admin/services/${r.id}`);
          return route.fulfill({ status: 204 });
        }
      }
      return route.fulfill({ status: 404, body: 'not stubbed' });
    },
  );
}

/** Saves a review screenshot (resting state: no focus ring). */
const shot = async (page: Page, name: string, blur = true) => {
  if (!SHOTS) return;
  // Only icons on screen: WebKit's decode() never settles for a lazy image it has not started loading.
  await page.locator('[data-catalog-app] img').evaluateAll((imgs) => {
    const onScreen = (imgs as HTMLImageElement[]).filter((img) => {
      const box = img.getBoundingClientRect();
      return box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth;
    });
    const decoded = Promise.all(onScreen.map((img) => img.decode().catch(() => {})));
    return Promise.race([decoded, new Promise((done) => setTimeout(done, 2000))]).then(() => {});
  });
  if (blur) await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(400); // let colour transitions settle
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

test('the CSS of the app page styles no Voidable element', () => {
  const css = readFileSync(new URL('../src/global.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = [...css.matchAll(/([^{}]+)\{/g)].map((m) => m[1]!.trim()).filter((s) => s.includes('app-page'));
  expect(selectors.length).toBeGreaterThan(5);
  expect(selectors.filter((s) => s.includes('void-'))).toEqual([]);
});

for (const theme of ['dark', 'light'] as const) {
  test.describe(`${theme}`, () => {
    test('catalog, launcher entry and custom app registration', async ({ page }) => {
      const fort: Fort = {
        operator: true,
        apps: CATALOG_APPS,
        records: [{ id: 'svc_a1', name: 'notes', url: 'http://notes.lan:8080', label: 'Notes' }],
        posts: [],
      };
      await stub(page, fort, theme);
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(`/forts/${FORT}/chat`);

      // The App Store is reached from the 9-dot launcher, not a new top bar button.
      await page.getByRole('button', { name: 'Open app launcher' }).click();
      await expect(page.locator('[data-action="app-store"]')).toBeVisible();
      await shot(page, `${theme}-launcher`);
      await page.locator('[data-action="app-store"]').click();
      await expect(page).toHaveURL(new RegExp(`/forts/${FORT}/apps$`));

      await expect(page.locator('[data-catalog-app]')).toHaveCount(3);
      await expect(page.locator('[data-catalog-app="ledger"] [data-compat]')).toBeVisible();
      await shot(page, `${theme}-catalog-desktop`);

      await page.locator('[data-action="add-custom"]').click();
      await page.locator('[data-field="url"] input').fill('http://wiki.lan:3000');
      await page.locator('[data-action="probe"]').click();
      await expect(page.locator('[data-probe="status_code"]')).toHaveText('200');
      await expect(page.locator('[data-field="name"] input')).toHaveValue('wiki');
      await shot(page, `${theme}-custom-app-form`);

      await page.locator('[data-action="save"]').click();
      await expect(page.locator('[data-installed="svc_1"]')).toBeVisible();
      expect(fort.posts[0].url).toBe(`/forts/${FORT}/api/admin/services?wait=true`);
      expect(fort.posts[0].body).toMatchObject({ url: 'http://wiki.lan:3000', name: 'wiki', label: 'Wiki', route: '/wiki' });
      await shot(page, `${theme}-installed`);

      // The new app is in the launcher at once.
      await page.getByRole('button', { name: 'Open app launcher' }).click();
      await expect(page.locator('.app-launcher__tile', { hasText: 'Wiki' })).toBeVisible();
    });

    test('an app delisted from the catalog is marked until it is removed', async ({ page }) => {
      const fort: Fort = {
        operator: true,
        apps: CATALOG_APPS,
        records: [{ id: 'svc_a1', name: 'notes', url: 'http://notes.lan:8080', label: 'Notes' }],
        posts: [],
      };
      await stub(page, fort, theme);
      await page.setViewportSize({ width: 1280, height: 860 });
      await page.goto(`/forts/${FORT}/apps`);
      const installedLink = page.locator('[data-view-link="installed"]');
      for (const [i, name] of ['example-app', 'beacon'].entries()) {
        await page.locator('[data-view-link="catalog"]').click();
        await page.locator(`[data-catalog-app="${name}"] void-card-title a`).click();
        await page.locator('[data-action="install"]').click();
        await page.locator('[data-bind="library"] input').fill('/srv/library');
        if (i === 0) await page.locator('[data-oidc="audience"] input').fill('workfort');
        for (const action of ['next', 'next', 'add-app']) await page.locator(`.app-store-dialog [data-action="${action}"]`).click();
        await expect(page.locator(`[data-installed="svc_${i + 1}"]`)).toBeVisible();
      }
      await expect(page.locator('[data-delisted]')).toHaveCount(0);

      // Offline: the rows are there, without a warning.
      fort.offline = true;
      await page.reload();
      await page.locator('[data-view-link="catalog"]').click();
      await expect(page.locator('[data-catalog-error]')).toBeVisible();
      await installedLink.click();
      await expect(page.locator('[data-installed]')).toHaveCount(3);
      await expect(page.locator('[data-delisted]')).toHaveCount(0);

      fort.offline = false;
      fort.apps = CATALOG_APPS.filter((a) => a.name !== 'beacon');
      await page.reload();
      await installedLink.click();
      const row = page.locator('[data-installed="svc_2"]');
      await expect(row.locator('[data-delisted]')).toHaveText('Delisted');
      await expect(row.locator('[data-delisted-note]')).toHaveText('No longer listed in the catalog. It stays registered until you remove it.');
      await expect(page.locator('[data-delisted]')).toHaveCount(1);
      await shot(page, `${theme}-delisted-remote`);
      await page.setViewportSize({ width: 390, height: 844 });
      await shot(page, `${theme}-delisted-remote-mobile`);

      await row.getByRole('button', { name: 'More actions for Beacon' }).click();
      await row.locator('[data-action="delete"]').click();
      await page.locator('[data-action="confirm-delete"]').click();
      await expect(row).toHaveCount(0);
      await expect(page.locator('[data-delisted]')).toHaveCount(0);
    });

    test('full-width cards with metadata, tags and a tag popover', async ({ page }) => {
      const fort: Fort = {
        operator: true,
        apps: WORKFORT_APPS,
        records: ['sharkfin', 'flow', 'hive', 'combine', 'nexus'].map((name, i) => ({
          id: `svc_${i}`, name, url: `http://${name}.lan:8080`, label: name[0]!.toUpperCase() + name.slice(1),
        })),
        posts: [],
      };
      await stub(page, fort, theme);
      for (const [width, height] of [[390, 844], [1440, 900], [2560, 1440]] as const) {
        await page.setViewportSize({ width, height });
        await page.goto(`/forts/${FORT}/apps`);
        await expect(page.locator('[data-catalog-app]')).toHaveCount(8);

        // The sidebar is beside the page, or a row above it on a phone; the page fills the rest, inside its margins.
        const phone = width < 768;
        const bar = (await page.locator('.app-store > void-sidebar').boundingBox())!;
        const links = await page.locator('[data-view-link]').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().toJSON() as DOMRect));
        if (phone) {
          expect(bar.width).toBe(width);
          expect(new Set(links.map((l) => l.top)).size).toBe(1);
          for (const l of links) expect(l.height).toBeGreaterThanOrEqual(44);
        } else {
          expect(new Set(links.map((l) => l.left)).size).toBe(1);
          expect(bar.y + bar.height).toBeCloseTo(height, 0);
        }
        await expect(page.locator('[data-view-link][aria-current="page"]')).toHaveText('Catalog');
        await expect(page.locator('[data-view-link="installed"]')).toHaveText('Installed5');
        await expect(page.locator('.app-store void-tabs, [data-action="catalog-source"]')).toHaveCount(0);
        await expect(page.locator('.app-store')).not.toContainText(CATALOG);
        await expect(page.locator('void-page-head p')).toBeVisible({ visible: !phone });
        const left = phone ? 0 : bar.width;
        const view = page.locator('.app-store void-page[width="full"]');
        // The page's scrollbar takes up room, except where the browser hides or floats it.
        const right = width - (await page.locator('.app-store__main').evaluate((el: HTMLElement) => el.offsetWidth - el.clientWidth));
        expect((await view.boundingBox())!.width).toBeCloseTo(right - left, 0);
        const margin = await view.evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
        expect(margin).toBeGreaterThanOrEqual(16);
        const grid = (await page.locator('.app-store__grid').boundingBox())!;
        expect(grid.x).toBeCloseTo(left + margin, 0);
        expect(grid.width).toBeCloseTo(right - left - 2 * margin, 0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        expect(await page.locator('.app-store__main').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
        const columns = await page.locator('.app-store__grid').evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length);
        if (width === 390) expect(columns).toBe(1);
        if (width === 1440) expect(columns).toBe(3);
        if (width === 2560) expect(columns).toBeGreaterThan(4);
        const [search, category] = await Promise.all(
          ['[data-catalog-search]', '.app-store__category'].map(async (sel) => (await page.locator(sel).boundingBox())!),
        );
        if (phone) {
          expect(category!.y).toBeGreaterThanOrEqual(search!.y + search!.height);
          const controls = ['[data-catalog-search]', '[data-catalog-category]', '[data-action="add-custom"]', '[data-catalog-app="sharkfin"] [data-action="all-tags"]'];
          for (const sel of controls) expect((await page.locator(sel).boundingBox())!.height, sel).toBeGreaterThanOrEqual(44);
        } else {
          expect(Math.abs(search!.y + search!.height / 2 - category!.y - category!.height / 2)).toBeLessThanOrEqual(1);
        }

        const card = page.locator('[data-catalog-app="sharkfin"]');
        await expect(card.locator('[data-app-meta]')).toHaveText('v0.104.0 by WorkFort');
        await expect(card.locator('[data-app-installed]')).toHaveText('Installed');
        await expect(page.locator('[data-catalog-app="uplink"] [data-app-installed]')).toHaveCount(0);
        expect(await card.locator('void-card-header').evaluate((el) => getComputedStyle(el).borderBottomWidth)).toBe('0px');
        await expect(card.locator('[data-app-tags] > [data-app-tag]')).toHaveText(['communication', 'agents']);
        await expect(page.locator('[data-catalog-app="replicator"] [data-action="all-tags"]')).toHaveCount(0);

        // Every card's ⋯ is on its tags' row, at the card's right edge, under the end of Installed.
        for (const name of ['sharkfin', 'flow', 'hive', 'combine', 'nexus']) {
          const box = async (sel: string) => (await page.locator(`[data-catalog-app="${name}"] ${sel}`).boundingBox())!;
          const [more, dot, body, tag, first] = [
            await box('[data-action="all-tags"]'), await box('[data-app-installed]'), await box('.app-store__meta'),
            await box('[data-app-tags] > [data-app-tag]:nth-of-type(2)'), await box('[data-app-tags] > [data-app-tag]:nth-of-type(1)'),
          ];
          expect(Math.abs(more.x + more.width - dot.x - dot.width), name).toBeLessThanOrEqual(1);
          expect(first.x, name).toBeCloseTo(body.x, 0);
          expect(more.x - tag.x - tag.width, name).toBeGreaterThan(8);
          expect(Math.abs(more.y + more.height / 2 - tag.y - tag.height / 2), name).toBeLessThanOrEqual(1);
        }
        await shot(page, `${theme}-store-${width}`);

        const all = card.locator('[data-all-tags]');
        await expect(all).toBeHidden();
        await card.getByRole('button', { name: 'All tags for Sharkfin' }).click();
        await expect(all).toBeVisible();
        const panel = (await all.boundingBox())!;
        expect(panel.x).toBeGreaterThan(0);
        expect(panel.x + panel.width).toBeLessThan(width);
        await expect(all.locator('[data-app-tag]')).toHaveText(['communication', 'agents', 'chat', 'files', 'search']);
        await expect(page).toHaveURL(/\/apps$/);
        await shot(page, `${theme}-store-${width}-tags`);
        await page.keyboard.press('Escape');
        await expect(all).toBeHidden();
        await expect(page).toHaveURL(/\/apps$/);

        // The rest of the card still opens the app.
        await card.locator('[data-app-meta]').click({ position: { x: 5, y: 5 }, force: true });
        await expect(page).toHaveURL(new RegExp(`/forts/${FORT}/apps/sharkfin$`));
        await expect(page.locator('[data-view="app"] h1')).toHaveText('Sharkfin');
      }
    });

    test('an app page: its layout, Back, links to it, and the setup window', async ({ page }) => {
      const uplink = {
        ...WORKFORT_APPS.find((a) => a.name === 'uplink')!,
        author: { name: 'WorkFort', url: 'https://workfort.example.org' },
        repo_url: 'https://git.example.org/uplink',
        docs_url: 'https://docs.example.org/uplink',
        description: 'Uplink gives every person and every agent in your Fort an email address. Read and answer mail in the browser, share an inbox with your team, and decide which messages an agent may answer.',
        commands: [
          { name: 'mail', description: 'Write an email from the current channel' },
          { name: 'inbox', description: 'Show unread messages in an inbox' },
        ],
      };
      const fort: Fort = {
        operator: true,
        apps: [...WORKFORT_APPS.filter((a) => a.name !== 'uplink'), uplink, CATALOG_APPS[2]],
        records: ['sharkfin', 'flow', 'hive', 'combine', 'nexus'].map((name, i) => ({ id: `svc_${i}`, name, url: `http://${name}.lan:8080`, label: name })),
        posts: [],
      };
      await stub(page, fort, theme);
      const view = page.locator('[data-view="app"]');
      const install = view.locator('[data-action="install"]');
      const box = async (sel: string) => (await view.locator(sel).boundingBox())!;
      for (const [width, height] of [[390, 844], [1440, 900]] as const) {
        const phone = width < 768;
        await page.setViewportSize({ width, height });
        await page.goto(`/forts/${FORT}/apps`);
        const card = page.locator('[data-catalog-app="uplink"]');
        await card.scrollIntoViewIfNeeded();
        const scrolled = await page.locator('.app-store__main').evaluate((el) => el.scrollTop);
        await card.locator('[data-app-meta]').click({ position: { x: 5, y: 5 }, force: true });
        await expect(page).toHaveURL(new RegExp(`/forts/${FORT}/apps/uplink$`));
        await expect(view.locator('h1')).toHaveText('Uplink');
        await expect(page.locator('[data-view-link][aria-current="page"]')).toHaveText('Catalog');
        await expect(install).toHaveText('Install');
        expect(await page.locator('.app-store__main').evaluate((el) => [el.scrollTop, el.scrollWidth - el.clientWidth])).toEqual([0, 0]);

        const [icon, button, about, commands, info] = [
          await box('.app-icon'), await box('[data-action="install"]'), await box('[data-app-about]'),
          await box('[data-app-commands]'), await box('[data-app-info]'),
        ];
        expect(commands.y).toBeGreaterThan(about.y + about.height);
        if (phone) {
          expect(icon.width).toBe(64);
          expect(button.height).toBe(44);
          expect(button.width).toBeCloseTo(info.width, 0);
          expect(button.width).toBeGreaterThan(width - 48);
          expect(info.y - commands.y - commands.height).toBeGreaterThanOrEqual(20);
          expect((await box('[data-action="all-apps"]')).height).toBeGreaterThanOrEqual(44);
        } else {
          expect(icon.width).toBe(72);
          expect(info.x).toBeGreaterThan(about.x + about.width);
          expect(Math.abs(info.y - about.y)).toBeLessThanOrEqual(1);
          expect(button.x + button.width).toBeCloseTo(info.x + info.width, 0);
        }
        await expect(view.locator('[data-info] .app-page__label')).toHaveText(['Security check', 'Source', 'Version', 'Made by', 'License', 'Links', 'Tags']);
        await expect(view.locator('[data-info="links"] a')).toHaveText(['Code', 'Documentation']);
        await expect(view).not.toContainText('ghcr.io');
        await expect(view).not.toContainText('\u2014');
        await shot(page, `${theme}-app-page-${width}`);

        await install.click();
        const setup = page.locator('.app-store-dialog');
        await setup.locator('[data-action="advanced"]').click();
        await expect(setup.locator('[data-app-image]')).toContainText('ghcr.io/example-org/example-app:0.1.0');
        await expect(setup.locator('[data-app-image]')).toContainText('linux/amd64, linux/arm64');
        await shot(page, `${theme}-app-setup-${width}`);
        await page.keyboard.press('Escape');
        await expect(setup).toHaveCount(0);

        // Back is where the catalog was, and Forward the app again.
        await page.goBack();
        await expect(page).toHaveURL(/\/apps$/);
        await expect(card).toBeInViewport();
        expect(await page.locator('.app-store__main').evaluate((el) => el.scrollTop)).toBeCloseTo(scrolled, 0);
        await page.goForward();
        await expect(view.locator('h1')).toHaveText('Uplink');
        await view.locator('[data-action="all-apps"]').click();
        await expect(page).toHaveURL(/\/apps$/);

        // Straight to a page: an installed app without commands, and one this version is too old for.
        await page.goto(`/forts/${FORT}/apps/sharkfin`);
        await expect(view.locator('[data-app-installed]')).toHaveText('Installed');
        await expect(install).toHaveText('Reinstall');
        await expect(view.locator('[data-app-commands]')).toHaveCount(0);
        // Many tags stay beside their label, at the right edge of the box.
        const [label, tags, last] = [await box('[data-info="tags"] .app-page__label'), await box('.app-page__values--tags'), await box('[data-app-tag]:last-child')];
        expect(tags.x).toBeGreaterThan(label.x + label.width);
        expect(last.x + last.width).toBeCloseTo(tags.x + tags.width, 0);
        await shot(page, `${theme}-app-page-installed-${width}`);
        await page.goto(`/forts/${FORT}/apps?install=ledger`);
        await expect(page).toHaveURL(/\/apps\/ledger$/);
        await expect(view.locator('[data-compat-issue]')).toContainText('Upgrade required');
        expect((await box('[data-compat-issue]')).y).toBeLessThan((await box('[data-app-about]')).y);
        await install.click({ force: true });
        await expect(setup).toHaveCount(0);
        await shot(page, `${theme}-app-page-upgrade-${width}`);
      }
    });

    for (const [width, height] of [[1280, 900], [390, 844]] as const) {
      test(`the setup window for another server at ${width}px`, async ({ page, context, browserName }) => {
        const phone = width < 480;
        const uplink = WORKFORT_APPS.find((a) => a.name === 'uplink')!;
        const fort: Fort = { operator: true, apps: [uplink], records: [], posts: [] };
        if (browserName === 'chromium') await context.grantPermissions(['clipboard-read', 'clipboard-write']);
        await stub(page, fort, theme);
        await page.setViewportSize({ width, height });
        const setup = page.locator('.app-store-dialog');
        const press = (name: string) => setup.locator(`[data-action="${name}"]`).click();
        const take = (name: string) => shot(page, `${theme}-another-server-${name}-${width}`, false);
        const ligatures = (sel: string) => setup.locator(sel).evaluate((el) => [getComputedStyle(el).fontVariantLigatures, getComputedStyle(el).fontFamily.includes('Mono')]);
        const open = async () => {
          await page.goto(`/forts/${FORT}/apps/uplink`);
          await page.locator('[data-view="app"] [data-action="install"]').click();
          await expect(setup.locator('[data-step]')).toBeVisible();
        };

        // The first time WorkFort can't know the audience. Nothing is red before a field was left.
        await open();
        await expect(setup.locator('[data-oidc]')).toHaveCount(1);
        await expect(setup.locator('[data-oidc="audience"]')).toBeVisible();
        await expect(setup.locator('[data-step-text]')).toHaveCount(0);
        await expect(setup.locator('[aria-invalid="true"]')).toHaveCount(0);
        await take('first-time');
        await setup.locator('[data-bind="library"] input').focus();
        await setup.locator('[data-oidc="audience"] input').focus();
        await expect(setup.locator('[aria-invalid="true"]')).toHaveCount(1);
        await press('next');
        await expect(setup.locator('[aria-invalid="true"]')).toHaveCount(2);
        await take('errors');
        await setup.locator('[data-bind="library"] input').fill('/srv/library');
        await setup.locator('[data-oidc="audience"] input').fill('workfort');
        await press('next');
        await expect(setup.locator('[data-step]')).toHaveText('Step 2 of 3');

        // The next time the audience is under Advanced settings too.
        await open();
        await expect(setup.locator('[data-step-text]')).toHaveText('WorkFort fills in the rest.');
        await expect(setup.locator('[data-oidc]')).toHaveCount(0);
        await setup.locator('[data-bind="library"] input').fill('/srv/library');
        await take('step-1');
        await press('advanced');
        await expect(setup.locator('[data-oidc="jwksUrl"] input')).toHaveValue('https://fort.example/jwks.json');
        expect(await ligatures('[data-oidc="jwksUrl"] input')).toEqual(['none', true]);
        expect(await ligatures('[data-app-image] dd >> nth=0')).toEqual(['none', true]);
        // The key is never in a `value` attribute, also after Show and Hide.
        const key = setup.locator('void-input[data-env="MEDIA_SIGNING_KEY"]');
        const secret = await key.locator('input').inputValue();
        expect(secret).toMatch(/^[0-9a-f]{64}$/);
        await expectSecretNotInMarkup(key, secret);
        await press('reveal');
        await expect(key.locator('input')).toHaveAttribute('type', 'text');
        await press('reveal');
        await expect(key.locator('input')).toHaveAttribute('type', 'password');
        await expectSecretNotInMarkup(key, secret);
        await press('new-key');
        await expect(key.locator('input')).not.toHaveValue(secret);
        const [label, image] = [await setup.locator('dt', { hasText: 'Image' }).boundingBox(), await setup.locator('[data-app-image] dd').first().boundingBox()];
        if (phone) expect(image!.y).toBeGreaterThanOrEqual(label!.y + label!.height - 1);
        else expect(image!.x).toBeGreaterThan(label!.x + label!.width);
        await press('advanced');

        await press('next');
        const file = setup.locator('[data-file=".env"]');
        const [name, show] = [await file.locator('.app-install__file-name').boundingBox(), await file.locator('[data-action="preview"]').boundingBox()];
        if (phone) expect(show!.y).toBeGreaterThanOrEqual(name!.y + name!.height);
        else expect(show!.x).toBeGreaterThanOrEqual(name!.x + name!.width);
        await take('step-2');
        await file.locator('[data-action="preview"]').click();
        await expect(file.locator('[data-preview]')).toContainText('OIDC_JWKS_URL=https://fort.example/jwks.json');
        await take('step-2-file');
        if (browserName === 'chromium') {
          await setup.locator('[data-file="docker-compose.yml"] [data-action="copy"]').click();
          await expect(setup.locator('[data-file="docker-compose.yml"] [data-action="copy"]')).toHaveText('Copied');
          expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('/srv/library:/library:ro');
        }
        // Nothing is wider than the window.
        expect(await setup.locator('void-dialog-body').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);

        await press('next');
        await expect(setup.locator('[data-app-address] input')).toHaveValue('http://uplink:8080');
        expect(await ligatures('[data-app-address] input')).toEqual(['none', true]);
        await take('step-3');
        await expect(setup).not.toContainText('\u2014');
        await press('add-app');
        await expect(page.locator('[data-installed="svc_0"]')).toBeVisible();
        expect(fort.posts).toEqual([
          { url: `/forts/${FORT}/api/admin/services?wait=true`, body: { name: 'uplink', label: 'Uplink', url: 'http://uplink:8080' } },
        ]);
      });
    }

    test('the setup window of a non-operator has two steps', async ({ page }) => {
      const uplink = WORKFORT_APPS.find((a) => a.name === 'uplink')!;
      const plain = app({ id: 'plain', name: 'plain', label: 'Plain', container: { ...app().container, env: [] } });
      await stub(page, { operator: false, apps: [uplink, plain], records: [], posts: [] }, theme);
      await saveSettings(page, { 'workfort:app-store:oidc:home': '{"audience":"workfort"}' });
      await page.setViewportSize({ width: 1280, height: 900 });
      const setup = page.locator('.app-store-dialog');
      for (const name of ['uplink', 'plain']) {
        await page.goto(`/forts/${FORT}/apps/${name}`);
        await page.locator('[data-view="app"] [data-action="install"]').click();
        await expect(setup.locator('[data-step]')).toHaveText('Step 1 of 2');
        await setup.locator('[data-bind="library"] input').fill('/srv/library');
        await shot(page, `${theme}-non-operator-${name}-step-1`, false);
        await setup.locator('[data-action="next"]').click();
        await expect(setup.locator('[data-step]')).toHaveText('Step 2 of 2');
        await expect(setup.locator('[data-file]')).toHaveCount(name === 'plain' ? 1 : 2);
        await expect(setup.locator('[data-ask-operator]')).toBeVisible();
        await shot(page, `${theme}-non-operator-${name}-step-2`, false);
        await setup.locator('[data-action="done"]').click();
        await expect(setup).toHaveCount(0);
      }
    });

    test('sidebar sections and links to them', async ({ page }) => {
      const fort: Fort = { operator: true, apps: WORKFORT_APPS, records: [{ id: 'svc_a1', name: 'notes', url: 'http://notes.lan:8080', label: 'Notes' }], posts: [] };
      await stub(page, fort, theme);
      const current = page.locator('[data-view-link][aria-current="page"]');
      for (const [width, height] of [[390, 844], [1440, 900]] as const) {
        await page.setViewportSize({ width, height });
        await page.goto(`/forts/${FORT}/apps?hosted=ledger`);
        await expect(current).toHaveText('Hosted services');
        await expect(current).toBeInViewport({ ratio: 1 });
        await expect(page.locator('.hosted-services input')).toHaveValue('ledger');
        await page.locator('[data-view-link="installed"]').click();
        await expect(current).toHaveText('Installed1');
        await expect(page).toHaveURL(/\/apps\?installed=$/);
        await expect(page.locator('[data-installed="svc_a1"]')).toBeVisible();
        await expect(page.locator('[data-catalog-search]')).toBeHidden();
        await page.locator('[data-view-link="catalog"]').focus();
        await page.keyboard.press('Enter');
        await expect(page.locator('[data-catalog-app="flow"]')).toBeVisible();
        await expect(page).toHaveURL(/\/apps$/);
        await page.goBack();
        await expect(page.locator('[data-installed="svc_a1"]')).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      }
    });

    test('a catalog that cannot be loaded says so, and Retry loads it', async ({ page }) => {
      const fort: Fort = { operator: true, apps: WORKFORT_APPS, records: [], posts: [], offline: true };
      await stub(page, fort, theme);
      for (const [width, height] of [[390, 844], [1440, 900]] as const) {
        fort.offline = true;
        await page.setViewportSize({ width, height });
        await page.goto(`/forts/${FORT}/apps`);
        const error = page.locator('[data-catalog-error]');
        await expect(error).toBeVisible();
        expect((await error.boundingBox())!.y).toBeLessThan((await page.locator('[data-catalog-search]').boundingBox())!.y);
        await expect(error.getByRole('button')).toHaveText(['Retry']);
        await shot(page, `${theme}-store-error-${width}`);

        fort.offline = false;
        await error.getByRole('button', { name: 'Retry' }).click();
        await expect(page.locator('[data-catalog-app]')).toHaveCount(8);
        await expect(error).toHaveCount(0);
      }
    });

    test('the Installed count stays while Settings is open, which has no catalog source', async ({ page }) => {
      const fort: Fort = {
        operator: true,
        apps: WORKFORT_APPS,
        records: ['sharkfin', 'flow', 'hive', 'combine', 'nexus'].map((name, i) => ({ id: `svc_${i}`, name, url: `http://${name}.lan:8080`, label: name })),
        posts: [],
      };
      await stub(page, fort, theme);
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`/forts/${FORT}/apps`);
      const count = page.locator('[data-view-link="installed"] .app-store__count');
      await expect(count).toHaveText('5');
      await page.getByRole('button', { name: 'Menu', exact: true }).click();
      await page.locator('void-dropdown-menu-item[value="settings"]').click();
      const settings = page.locator('void-dialog.settings');
      await expect(settings.getByText('Color scheme')).toBeVisible();
      await expect(count).toBeVisible();
      await expect(count).toHaveText('5');
      await expect(settings).not.toContainText('Catalog source');
      await shot(page, `${theme}-store-settings-open`);
      await page.keyboard.press('Escape');
      await expect(count).toHaveText('5');
    });

    test('an admin manages the sources of the fort', async ({ page }) => {
      const COMPANY = 'https://apps.example.com/catalog.json';
      const fort: Fort = {
        operator: true,
        role: 'admin',
        sourcesEditable: true,
        apps: WORKFORT_APPS,
        records: ['sharkfin', 'flow', 'hive', 'combine', 'nexus'].map((name, i) => ({ id: `svc_${i}`, name, url: `http://${name}.lan:8080`, label: name })),
        posts: [],
      };
      await stub(page, fort, theme);
      const catalog = { schema_version: 1, updated_at: '2026-12-18T06:20:00Z', apps: CATALOG_APPS };
      await page.route(/^https?:\/\/apps\.example\.com\/catalog\.json$/, (r) => r.fulfill({ json: catalog, headers: { 'access-control-allow-origin': '*' } }));
      for (const [width, height] of [[1440, 900], [390, 844]] as const) {
        fort.sources = [{ id: 'workfort-official', name: 'WorkFort', url: CATALOG }];
        fort.posts = [];
        const phone = width < 768;
        await page.setViewportSize({ width, height });
        await page.goto(`/forts/${FORT}/apps`);
        await expect(page.locator('[data-view-link]')).toHaveText(['Catalog', 'Installed5', 'Hosted services', 'Sources']);
        const nav = page.locator('.app-store void-nav-links');
        if (phone) expect(await nav.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeGreaterThan(0);
        const current = page.locator('[data-view-link][aria-current="page"]');
        await page.locator('[data-view-link="sources"]').click();
        await expect(page).toHaveURL(/\/apps\?sources=$/);
        await expect(current).toHaveText('Sources');
        await expect(current).toBeInViewport({ ratio: 1 });
        await expect(page.locator('h1')).toHaveText('Sources');

        await page.locator('[data-action="add-source"]').click();
        const dialog = page.locator('[data-source-dialog]');
        await dialog.locator('[data-source-field="name"] input').fill('Example company');
        const address = dialog.locator('[data-source-field="url"] input');
        await address.fill(COMPANY);
        const title = dialog.locator('void-dialog-title');
        await page.waitForTimeout(400); // the window's entrance
        const before = (await title.boundingBox())!.y;
        await address.fill(COMPANY.replace('https', 'http'));
        await expect(dialog.locator('[data-source-unencrypted]')).toBeVisible();
        // The window grows downwards: its top stays.
        expect((await title.boundingBox())!.y).toBeCloseTo(before, 0);
        const save = dialog.locator('[data-action="save-source"]');
        await expect(save).toBeInViewport({ ratio: 1 });
        if (phone) {
          for (const control of [address, save, dialog.locator('[data-action="cancel-source"]')]) {
            expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
          }
        }
        await shot(page, `${theme}-source-add-${width}`);
        await address.fill(COMPANY);
        await save.click();
        await expect(dialog).toHaveCount(0);
        const row = page.locator('[data-source="src_1"]');
        await expect(row.locator('[data-source-count]')).toHaveText('3 apps');
        await expect(page.locator('[data-source="workfort-official"] [data-source-count]')).toHaveText('8 apps');
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        expect(await page.locator('.app-store__main').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
        const menu = row.getByRole('button', { name: 'Actions for Example company' });
        // The menu is as far from the right edge as the name is from the left one, and only one line separates two rows.
        const [m, r, n] = [(await menu.boundingBox())!, (await row.boundingBox())!, (await row.locator('strong').boundingBox())!];
        expect(r.x + r.width - m.x - m.width).toBeCloseTo(n.x - r.x, 0);
        // The frame ends where its rows end, also on a wide page.
        const frame = (await page.locator('.app-sources').boundingBox())!;
        expect(frame.x + frame.width - r.x - r.width).toBeLessThanOrEqual(2);
        expect(await page.locator('.app-sources void-rows, .app-sources void-row').evaluateAll((els) =>
          els.flatMap((el) => [getComputedStyle(el).borderTopWidth, getComputedStyle(el).borderBottomWidth]).filter((w) => w !== '0px').length)).toBe(1);
        await shot(page, `${theme}-sources-${width}`);

        await menu.click();
        await expect(row.getByRole('menuitem')).toHaveText(['Edit', 'Refresh', 'Remove']);
        await shot(page, `${theme}-sources-menu-${width}`);
        await row.getByRole('menuitem', { name: 'Edit' }).click();
        await expect(title).toHaveText('Edit source');
        await dialog.locator('[data-source-field="name"] input').fill('Head office');
        await page.keyboard.press('Enter');
        await expect(row).toContainText('Head office');

        await page.reload();
        await expect(current).toHaveText('Sources');
        await expect(current).toBeInViewport({ ratio: 1 });
        await page.goBack();
        await expect(page.locator('[data-catalog-app]')).toHaveCount(11);
        await expect(current).toBeInViewport({ ratio: 1 });
        await page.goForward();

        await page.getByRole('button', { name: 'Actions for Head office' }).click();
        await row.getByRole('menuitem', { name: 'Remove' }).click();
        await expect(page.locator('[data-remove-source-dialog]')).toContainText('Remove Head office?');
        await shot(page, `${theme}-source-remove-${width}`);
        await page.locator('[data-action="confirm-remove-source"]').click();
        await expect(row).toHaveCount(0);
        const api = `/forts/${FORT}/api/admin/catalog-sources`;
        expect(fort.posts).toEqual([
          { url: `POST ${api}`, body: { name: 'Example company', url: COMPANY } },
          { url: `PATCH ${api}/src_1`, body: { name: 'Head office' } },
          { url: `DELETE ${api}/src_1`, body: null },
        ]);

        // A source that fails leads here, and an empty list stays empty.
        fort.offline = true;
        await page.goto(`/forts/${FORT}/apps`);
        await expect(page.locator('[data-catalog-error]').getByRole('button')).toHaveText(['Retry', 'Sources']);
        await shot(page, `${theme}-sources-failed-${width}`);
        await page.locator('[data-catalog-error] [data-action="open-sources"]').click();
        await expect(page.locator('[data-source-failed]')).toHaveText('Could not load');
        fort.offline = false;
        fort.sources = [];
        await page.goto(`/forts/${FORT}/apps`);
        await expect(page.locator('[data-no-sources]')).toBeVisible();
        await expect(page.locator('[data-catalog-app]')).toHaveCount(0);
      }
    });

    test('only those whom Pylon lets change the sources see Sources', async ({ page }) => {
      const fort: Fort = { operator: true, role: 'admin', apps: WORKFORT_APPS, records: [], posts: [], offline: true, sources: [{ id: 'workfort-official', name: 'WorkFort', url: CATALOG }] };
      await stub(page, fort, theme);
      await page.setViewportSize({ width: 1440, height: 900 });
      for (const role of ['super_admin', 'admin', 'user']) {
        fort.role = role;
        await page.goto(`/forts/${FORT}/apps?sources=`);
        await expect(page.locator('[data-catalog-error]')).toContainText('Could not load WorkFort');
        await expect(page.locator('[data-catalog-error]').getByRole('button')).toHaveText(['Retry']);
        await expect(page.locator('[data-view-link]')).toHaveCount(3);
        await expect(page.locator('[data-view="sources"], [data-action="add-source"]')).toHaveCount(0);
      }
      expect(fort.posts).toEqual([]);
    });

    test('mobile, empty catalog and non-operator', async ({ page }) => {
      const fort: Fort = { operator: false, apps: [], records: [], posts: [] };
      await stub(page, fort, theme);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`/forts/${FORT}/apps`);
      await expect(page.locator('[data-forbidden]')).toContainText('Fort operator permission required to manage apps');
      await expect(page.locator('[data-catalog-empty]')).toBeVisible();
      await expect(page.locator('[data-action="add-custom"]')).toHaveCount(0);
      await shot(page, `${theme}-mobile-empty-readonly`);
    });

    test('mobile catalog', async ({ page }) => {
      const fort: Fort = { operator: true, apps: CATALOG_APPS, records: [], posts: [] };
      await stub(page, fort, theme);
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(`/forts/${FORT}/apps`);
      await expect(page.locator('[data-catalog-app]')).toHaveCount(3);
      await shot(page, `${theme}-mobile-catalog`);
    });
  });
}
