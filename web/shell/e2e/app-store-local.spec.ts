// SPDX-License-Identifier: Apache-2.0
/**
 * App Store Phase B in a real browser: the desktop app's Local WorkFort fort
 * (`local`) installs catalog apps as local containers through the
 * `local_app_*` commands (stubbed here) and manages them on the
 * Installed tab, in both colour schemes.
 * Set `APP_STORE_SCREENSHOTS=<dir>` to save review screenshots.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { installHostMock } from './harness';
import { saveSettings } from './settings';

const FORT = 'local';
const CATALOG = 'https://docs.workfort.dev/catalog.json';
const SHOTS = process.env.APP_STORE_SCREENSHOTS;

const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40"><rect width="40" height="40" rx="8" fill="#5b7cfa"/><path d="M12 28V12h6l4 8 4-8h2v16h-4v-8l-3 6h-2l-3-6v8z" fill="#fff"/></svg>`;

const APP = {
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
};

/** Answers the Local WorkFort app commands; state on `window.__local`. */
function mockLocalApps(): void {
  const w = window as any;
  const status = (name: string, label: string, state: string, detail: string) => ({
    name,
    label,
    version: '0.1.0',
    image: `ghcr.io/example-org/${name}:0.1.0`,
    url: `http://workfort-app-${name}:8080`,
    container: `workfort-app-${name}`,
    state,
    detail,
  });
  w.__local = {
    calls: [] as { cmd: string; args: unknown }[],
    apps: [status('beacon', 'Beacon', 'stopped', 'Exited (0) 3 minutes ago')],
  };
  const answer = async (cmd: string, args: any) => {
    const local = w.__local;
    if (cmd.startsWith('local_')) local.calls.push({ cmd, args });
    switch (cmd) {
      case 'check_oidc_session':
        return { authenticated: true, identity: { role: 'admin' } };
      case 'local_app_oidc_context':
        return { issuer: 'http://127.0.0.1:16180', audience: 'workfort-local', jwksUrl: 'http://pylon:18000/.well-known/jwks.json' };
      case 'local_pick_directory':
        return '/home/sam/library';
      case 'local_app_install': {
        await new Promise((r) => setTimeout(r, 300));
        local.apps = [...local.apps.filter((a: any) => a.name !== args.spec.name), status(args.spec.name, args.spec.label, 'running', 'Up 4 seconds')];
        return { url: `http://workfort-app-${args.spec.name}:${args.spec.container.port}` };
      }
      case 'local_app_list':
        return local.apps;
      case 'local_app_stop':
      case 'local_app_start':
        local.apps = local.apps.map((a: any) =>
          a.name === args.name ? { ...a, state: cmd === 'local_app_stop' ? 'stopped' : 'running' } : a,
        );
        return null;
      case 'local_app_logs':
        return '2026-12-18T13:40:02Z INFO example-app 0.1.0 starting\n2026-12-18T13:40:02Z INFO data dir /data\n2026-12-18T13:40:03Z INFO validating tokens for issuer http://127.0.0.1:16180\n2026-12-18T13:40:03Z INFO listening on :8080';
      case 'local_app_uninstall':
        local.apps = local.apps.filter((a: any) => a.name !== args.name);
        return null;
      default:
        return null;
    }
  };
  w.__host.commands = new Proxy({}, { get: (_, cmd: string) => (args: any) => answer(cmd, args) });
}

interface Fort {
  records: { id: string; name: string; url: string; label: string }[];
  posts: { url: string; body: any }[];
  deletes: string[];
}

async function stub(page: Page, fort: Fort, theme: 'dark' | 'light') {
  await saveSettings(page, { 'wf-theme': theme });
  await page.addInitScript(installHostMock);
  await page.addInitScript(mockLocalApps);
  await page.routeWebSocket(/\/ws\/shell$/, () => {});
  await page.route((u) => u.pathname === '/api/forts', (r) => r.fulfill({ json: [{ name: FORT, local: true }] }));
  await page.route((u) => u.pathname === '/api/notifications', (r) => r.fulfill({ json: { notifications: [], unread: 0 } }));
  await page.route(CATALOG, (r) =>
    r.fulfill({ json: { schema_version: 1, updated_at: '2026-12-18T06:20:00Z', apps: [APP] }, headers: { 'access-control-allow-origin': '*' } }),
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
            services: fort.records.map((r) => ({ name: r.name, label: r.label, route: `/${r.name}`, connected: true, ui: true, display: 'nav' })),
            conflicts: [],
          },
        });
      }
      if (path === '/session') return route.fulfill({ json: { authenticated: true, role: 'admin' } });
      if (path === '/theme') return route.fulfill({ status: 204 });
      if (path === '/admin/services' && req.method() === 'GET') return route.fulfill({ json: { services: fort.records } });
      if (path === '/admin/services' && req.method() === 'POST') {
        const body = req.postDataJSON();
        fort.posts.push({ url: url.pathname + url.search, body });
        const rec = { id: `svc_${fort.records.length + 1}`, ...body };
        fort.records.push(rec);
        return route.fulfill({ status: 201, json: rec });
      }
      if (path.startsWith('/admin/services/') && req.method() === 'DELETE') {
        const id = path.slice('/admin/services/'.length);
        fort.deletes.push(id);
        fort.records = fort.records.filter((r) => r.id !== id);
        return route.fulfill({ status: 204 });
      }
      return route.fulfill({ status: 404, body: 'not found' });
    },
  );
}

/** Saves a review screenshot (resting state: no focus ring). */
const shot = async (page: Page, name: string, blur = true) => {
  if (!SHOTS) return;
  if (blur) await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

/** Chooses an item of a row's three-dot menu. */
const choose = async (row: Locator, action: string) => {
  await row.getByRole('button', { name: /^More actions for / }).click();
  await row.locator(`[data-action="${action}"]`).click();
};

const localCalls = (page: Page) => page.evaluate(() => (window as any).__local.calls as { cmd: string; args: any }[]);

for (const theme of ['dark', 'light'] as const) {
  test(`${theme}: install, lifecycle and uninstall on Local WorkFort`, async ({ page }) => {
    const fort: Fort = { records: [], posts: [], deletes: [] };
    await stub(page, fort, theme);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`/forts/${FORT}/apps`);

    await page.locator('[data-catalog-app="example-app"] void-card-title a').click();
    await page.locator('[data-action="install"]').click();
    const setup = page.locator('.app-store-dialog');
    const invalid = setup.locator('[aria-invalid="true"]');
    await expect(setup.locator('[data-bind="library"]')).toBeVisible();
    await expect(setup.locator('[data-oidc], [data-env], [data-step]')).toHaveCount(0);
    await expect(invalid).toHaveCount(0);
    await shot(page, `${theme}-local-install`, false);
    await setup.locator('[data-action="install-local"]').click();
    await expect(invalid).toHaveCount(1);
    await expect(setup).toContainText('Choose a folder');
    await shot(page, `${theme}-local-install-error`, false);
    expect((await localCalls(page)).some((c) => c.cmd === 'local_app_install')).toBe(false);
    await setup.locator('[data-browse="library"]').click();
    await expect(setup.locator('[data-bind="library"] input')).toHaveValue('/home/sam/library');
    await expect(invalid).toHaveCount(0);

    const toggle = setup.getByRole('button', { name: 'Advanced settings' });
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(setup.locator('[data-oidc="issuer"] input')).toHaveValue('http://127.0.0.1:16180');
    await expect(setup.locator('[data-oidc="issuer"] input')).toHaveCSS('font-variant-ligatures', 'none');
    const key = setup.locator('[data-env="MEDIA_SIGNING_KEY"] input');
    await expect(key).toHaveAttribute('type', 'password');
    await shot(page, `${theme}-local-install-advanced`, false);
    await setup.locator('[data-action="reveal"]').click();
    await expect(key).toHaveAttribute('type', 'text');
    const before = await key.inputValue();
    await setup.locator('[data-action="new-key"]').click();
    await expect(key).not.toHaveValue(before);
    const secret = await key.inputValue();

    await setup.locator('[data-action="install-local"]').click();
    await expect(page.locator('[data-installed="svc_1"]')).toBeVisible();
    expect(fort.posts[0]).toEqual({
      url: `/forts/${FORT}/api/admin/services?wait=true`,
      body: { name: 'example-app', label: 'Example App', url: 'http://workfort-app-example-app:8080' },
    });
    const install = (await localCalls(page)).find((c) => c.cmd === 'local_app_install');
    expect(install?.args.inputs.env.MEDIA_SIGNING_KEY).toBe(secret);
    expect(install?.args.inputs.binds).toEqual({ library: '/home/sam/library' });

    await expect(page.locator('[data-installed="svc_1"] [data-local-state]')).toHaveText('Running');
    await expect(page.locator('[data-local-app="beacon"] [data-local-state]')).toHaveText('Stopped');
    // Beacon is not in the catalog; the app just installed is.
    const beacon = page.locator('[data-local-app="beacon"]');
    await expect(page.locator('[data-delisted]')).toHaveCount(1);
    await expect(beacon.locator('[data-delisted]')).toHaveText('Delisted');
    await expect(beacon.locator('[data-delisted-note]')).toHaveText('No longer listed in the catalog. Uninstall it if you no longer need it.');
    await beacon.locator('[data-action="start"]').click();
    await expect(beacon.locator('[data-delisted-note]')).toHaveText('No longer listed in the catalog. It is still running until you uninstall it.');
    await shot(page, `${theme}-local-installed`);

    await choose(page.locator('[data-installed="svc_1"]'), 'logs');
    await expect(page.locator('[data-logs]')).toContainText('listening on :8080');
    await shot(page, `${theme}-local-logs`);
    await page.keyboard.press('Escape');

    await page.locator('[data-installed="svc_1"] [data-action="stop"]').click();
    await expect(page.locator('[data-installed="svc_1"] [data-local-state]')).toHaveText('Stopped');
    await expect(page.locator('[data-installed="svc_1"] [data-action="start"]')).toBeVisible();

    await choose(page.locator('[data-installed="svc_1"]'), 'uninstall');
    await page.locator('[data-remove-data]').click();
    await shot(page, `${theme}-local-uninstall`);
    await page.locator('[data-action="confirm-uninstall"]').click();
    await expect(page.locator('[data-installed="svc_1"]')).toHaveCount(0);
    expect(fort.deletes).toEqual(['svc_1']);
    const un = (await localCalls(page)).find((c) => c.cmd === 'local_app_uninstall');
    expect(un?.args).toEqual({ name: 'example-app', removeData: true });

    await choose(beacon, 'uninstall');
    await page.locator('[data-action="confirm-uninstall"]').click();
    await expect(beacon).toHaveCount(0);
  });

  test(`${theme}: the setup window on a phone-sized screen, and on to another server`, async ({ page }) => {
    await stub(page, { records: [], posts: [], deletes: [] }, theme);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/forts/${FORT}/apps/example-app`);
    await page.locator('[data-view="app"] [data-action="install"]').click();
    const setup = page.locator('.app-store-dialog');
    await expect(setup.locator('[data-bind="library"]')).toBeVisible();
    await shot(page, `${theme}-local-install-390`, false);
    await setup.locator('[data-action="advanced"]').click();
    await setup.locator('[data-app-image]').scrollIntoViewIfNeeded();
    expect(await setup.locator('void-dialog-body').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    await shot(page, `${theme}-local-install-advanced-390`, false);
    await setup.locator('[data-action="advanced"]').click();
    await setup.getByRole('button', { name: 'More actions' }).click();
    await shot(page, `${theme}-local-install-menu-390`, false);
    await page.getByRole('menuitem', { name: 'Install on another server' }).click();
    await expect(setup.locator('[data-step]')).toHaveText('Step 1 of 3');
    await expect(setup.locator('[data-browse]')).toHaveCount(0);

    // This computer's addresses are shown with a note, which doesn't block Next.
    await expect(setup.locator('[data-oidc="issuer"] input')).toHaveValue('http://127.0.0.1:16180');
    await expect(setup.locator('[data-oidc="jwksUrl"] input')).toHaveValue('http://pylon:18000/.well-known/jwks.json');
    await expect(setup.locator('[data-address-note]')).toBeVisible();
    await expect(setup.locator('[data-step-text]')).toHaveCount(0);
    await expect(setup.locator('[aria-invalid="true"]')).toHaveCount(0);
    expect(await setup.locator('void-dialog-body').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
    await shot(page, `${theme}-local-another-server-390`, false);
    await page.setViewportSize({ width: 1280, height: 900 });
    await shot(page, `${theme}-local-another-server`, false);
    await setup.locator('[data-bind="library"] input').fill('/srv/library');
    await setup.locator('[data-action="next"]').click();
    await expect(setup.locator('[data-step]')).toHaveText('Step 2 of 3');
  });
}
