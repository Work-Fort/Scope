// SPDX-License-Identifier: Apache-2.0
/**
 * App Store (Phase A) in a real browser: the catalog.json v1 browser, the
 * custom app form (probe + register with `?wait=true`), the registered apps
 * list and the non-operator (403) read-only view, in both colour schemes.
 * Set `APP_STORE_SCREENSHOTS=<dir>` to save review screenshots.
 */
import { expect, test, type Page } from '@playwright/test';
import { expectSecretNotInMarkup } from './secret-markup';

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
      { name: 'library', mount_path: '/library', kind: 'bind', read_only: true, description: 'Host directory containing read-only source files' },
    ],
    env: [
      { name: 'OIDC_ISSUER', required: true, default: '${WORKFORT_OIDC_ISSUER}', description: 'Fort OIDC issuer URL' },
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

interface Fort {
  operator: boolean;
  apps: unknown[];
  records: { id: string; name: string; url: string; label: string }[];
  posts: { url: string; body: unknown }[];
  /** The catalog can't be reached. */
  offline?: boolean;
}

async function stub(page: Page, fort: Fort, theme: 'dark' | 'light') {
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), theme);
  await page.routeWebSocket(/\/ws\/shell$/, () => {});
  await page.route((u) => u.pathname === '/api/forts', (r) => r.fulfill({ json: [{ name: FORT, local: true }] }));
  await page.route((u) => u.pathname === '/api/notifications', (r) => r.fulfill({ json: { notifications: [], unread: 0 } }));
  await page.route(CATALOG, (r) =>
    fort.offline ? r.abort() : r.fulfill({ json: { schema_version: 1, updated_at: '2026-12-18T06:20:00Z', apps: fort.apps }, headers: { 'access-control-allow-origin': '*' } }),
  );
  await page.route('https://apps.example.org/icon.svg', (r) => r.fulfill({ body: ICON, contentType: 'image/svg+xml' }));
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
      if (path === '/session') return route.fulfill({ json: { authenticated: true, role: fort.operator ? 'admin' : 'user' } });
      if (path === '/theme') return route.fulfill({ status: 204 });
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
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(400); // let colour transitions settle
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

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
      await page.locator('[data-catalog-app]').first().locator('img').evaluate((img: HTMLImageElement) => img.decode().catch(() => {}));
      await shot(page, `${theme}-catalog-desktop`);

      await page.locator('[data-catalog-app="example-app"] void-card-title button').click();
      await expect(page.locator('[data-deploy-pending]')).toBeVisible();
      await page.locator('[data-oidc="issuer"] input').fill('https://id.example.com');
      await page.locator('[data-oidc="audience"] input').fill('workfort');
      await page.locator('[data-oidc="jwksUrl"] input').fill('http://id.lan:8080/jwks');
      await page.locator('[data-bind="library"] input').fill('/srv/library');
      await expect(page.locator('[data-compose]')).toContainText('/srv/library:/library:ro');

      // The generated key is in the password field from its first render, but
      // never in a `value` attribute, also after Show and Hide.
      const key = page.locator('void-input[data-env="MEDIA_SIGNING_KEY"]');
      const secret = await key.locator('input').inputValue();
      expect(secret.length).toBeGreaterThanOrEqual(32);
      await expectSecretNotInMarkup(key, secret);
      const row = page.locator('.app-detail__env', { has: key });
      await row.getByRole('button', { name: 'Show', exact: true }).click();
      await expect(key.locator('input')).toHaveAttribute('type', 'text');
      await row.getByRole('button', { name: 'Hide', exact: true }).click();
      await expect(key.locator('input')).toHaveAttribute('type', 'password');
      await expect(key.locator('input')).toHaveValue(secret);
      await expectSecretNotInMarkup(key, secret);
      await shot(page, `${theme}-app-detail`);
      await page.locator('[data-compose]').scrollIntoViewIfNeeded();
      await shot(page, `${theme}-app-deploy`);
      await page.keyboard.press('Escape');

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
      const installedTab = page.locator('void-tabs-trigger[value="installed"]');
      for (const [i, name] of ['example-app', 'beacon'].entries()) {
        await page.locator('void-tabs-trigger[value="catalog"]').click();
        await page.locator(`[data-catalog-app="${name}"] void-card-title button`).click();
        await page.locator('[data-action="register-instance"]').click();
        await page.locator('[data-action="save"]').click();
        await expect(page.locator(`[data-installed="svc_${i + 1}"]`)).toBeVisible();
      }
      await expect(page.locator('[data-delisted]')).toHaveCount(0);

      // Offline: the rows are there, without a warning.
      fort.offline = true;
      await page.reload();
      await expect(page.locator('[data-catalog-error]')).toBeVisible();
      await installedTab.click();
      await expect(page.locator('[data-installed]')).toHaveCount(3);
      await expect(page.locator('[data-delisted]')).toHaveCount(0);

      fort.offline = false;
      fort.apps = CATALOG_APPS.filter((a) => a.name !== 'beacon');
      await page.reload();
      await installedTab.click();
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
