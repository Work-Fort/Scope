// SPDX-License-Identifier: Apache-2.0
/**
 * Access from the fort's Pylon, in a real browser: its build runs with Scope's Voidable,
 * only with the right bytes, and never mixed with another build. `SHELL_BUILT=1` runs
 * this with the shell as it ships.
 */
import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { answerRead, bundlesBody, serviceEntry } from '../src/access/fixture';
import { sharedUIManifest } from '../src/lib/shared-ui.fixture';
import { buildSharedUI } from './fixtures/shared-ui-bundle';
import { saveSettings } from './settings';

const versionOf = (name: string): string =>
  JSON.parse(readFileSync(new URL(`../node_modules/@voidable/${name}/package.json`, import.meta.url), 'utf8')).version;
const built = { ui: versionOf('ui'), theme: versionOf('theme') };
const SHOTS = process.env.ACCESS_SHOTS;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${test.info().project.name}/shared-ui-${name}.png` });
};

let code: string;
test.beforeAll(async () => { code = await buildSharedUI(); });

interface Build { manifest: ReturnType<typeof sharedUIManifest>; code: string }
/** A build that shows its mark, so that one can be told from another. */
const release = (mark: string, over: Record<string, unknown> = {}): Build => {
  const marked = `${code}\n;(globalThis.__builds ??= []).push(${JSON.stringify(mark)});`;
  return { manifest: sharedUIManifest(marked, built, over), code: marked };
};
/** `lost`: Scope can't look it up when it is asked for the shared UI. */
interface Fort { embedded?: boolean; lost?: boolean; pylon?: null; build?: Build }

/** The backend. `forts` can be changed at any time, as when Pylon is upgraded. Returns the shared UI's requests. */
async function serve(page: Page, forts: Record<string, Fort>, theme = 'dark'): Promise<string[]> {
  const asked: string[] = [];
  await saveSettings(page, { 'wf-theme': theme });
  await page.addInitScript(() => {
    const w = window as any;
    w.__twice = [];
    const define = customElements.define.bind(customElements);
    customElements.define = (name, ...rest) => {
      if (customElements.get(name)) w.__twice.push(name);
      return define(name, ...rest);
    };
  }, theme);
  await page.routeWebSocket(/\/ws\/shell$/, () => {});
  await page.route((u) => u.pathname === '/api/forts', (r) => r.fulfill({
    json: Object.entries(forts).map(([name, f]) => ({ name, local: true, pylon: f.pylon === null ? undefined : 'https://pylon.example', embedded: f.embedded })),
  }));
  await page.route((u) => u.pathname === '/api/notifications', (r) => r.fulfill({ json: { notifications: [], unread: 0 } }));
  await page.route((u) => /^\/forts\/\w+\/api\//.test(u.pathname), (route) => {
    const url = new URL(route.request().url());
    const [, name, path] = /^\/forts\/(\w+)\/api\/(.*)$/.exec(url.pathname)!;
    const { build, lost } = forts[name!]!;
    if (path!.startsWith('shared-ui/')) {
      asked.push(`${name} ${path}`);
      if (path === 'shared-ui/manifest' && build) return route.fulfill({ json: build.manifest, headers: { 'cache-control': 'no-store' } });
      if (build && `/api/${path}` === `${build.manifest.asset_base_path}${build.manifest.entry_path}`) {
        return route.fulfill({ body: build.code, contentType: 'text/javascript; charset=utf-8', headers: { 'cache-control': 'private, max-age=31536000, immutable' } });
      }
      const older = path === 'shared-ui/manifest' && !lost;
      return route.fulfill({ status: 404, body: 'not found', headers: older ? { 'x-scope-shared-ui': 'not-delivered' } : {} });
    }
    if (path === 'services') {
      return route.fulfill({
        json: { fort: name, conflicts: [], services: [serviceEntry, { name: 'hive', label: 'Hive', route: '/hive', connected: true, ui: true, display: 'nav' }] },
      });
    }
    if (path === 'session') return route.fulfill({ json: { authenticated: true, role: 'user' } });
    if (path!.endsWith('/validate')) return route.fulfill({ json: { report: { valid: true } } });
    const body = route.request().method() === 'GET' ? answerRead(`/forts/home/api/${path}${url.search}`) : undefined;
    return body ? route.fulfill({ json: body }) : route.fulfill({ status: 404, body: 'not stubbed' });
  });
  return asked;
}
const EDITOR = (fort: string) => `/forts/${fort}/access/service/combine`;
/** The editor is there. The dev server's first page takes long to come. */
const opened = (page: Page) => expect(people(page).getByRole('treeitem')).toHaveCount(8, { timeout: 20_000 });
const people = (page: Page) => page.getByRole('tree', { name: 'Teams, people and agents' });
const builds = (page: Page) => page.evaluate(() => (window as any).__builds ?? []);
const buildIds = (asked: string[]) => [...new Set(asked.flatMap((a) => /builds\/(\w+)/.exec(a)?.[1] ?? []))];

for (const theme of ['dark', 'light'] as const) {
  test(`the fort’s own build runs with Scope’s Voidable (${theme})`, async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const one = release('one');
    const asked = await serve(page, { home: { build: one } }, theme);
    await page.goto(EDITOR('home'));
    await opened(page);
    expect(await builds(page)).toEqual(['one']); // Run once, though it is both a script and an import.
    expect(asked[0]).toBe('home shared-ui/manifest');
    expect(buildIds(asked)).toEqual([one.manifest.build_id]);
    expect(await page.evaluate(() => (window as any).__sharedVoidable)).toEqual([built.ui]);
    expect(await page.evaluate(() => (window as any).__twice)).toEqual([]);
    expect(await page.evaluate(() => ['void-tree', 'void-tabs', 'void-input', 'void-button']
      .filter((n) => !customElements.get(n) || !(document.querySelector(`.access-surface ${n}`) instanceof customElements.get(n)!)))).toEqual([]);
    await shot(page, `service-${theme}`);

    // The other surface comes from the same build, without another request.
    const before = asked.length;
    await page.getByRole('link', { name: 'Access' }).click();
    await page.getByRole('button', { name: 'Open bundles' }).click();
    await expect(page.getByText(bundlesBody.bundles[0]!.description).first()).toBeVisible();
    expect(asked).toHaveLength(before);
    expect(errors).toEqual([]);
  });
}

test('an upgrade and a rollback leave the open page and its unsaved changes alone', async ({ page }) => {
  const [old, next] = [release('old'), release('next')];
  const forts: Record<string, Fort> = { home: { build: old } };
  const asked = await serve(page, forts);
  await page.goto(EDITOR('home'));
  await page.getByRole('searchbox', { name: /Search 1,2\d\d teams/ }).fill('jonas-reed');
  await page.getByRole('treeitem', { name: /jonas-reed/ }).first().click();
  await page.getByRole('button', { name: 'Remove Manage check secrets' }).click();
  const unsaved = page.getByRole('region', { name: 'Unsaved changes' });
  await expect(unsaved).toContainText('1 unsaved change');
  await page.getByRole('searchbox', { name: /Search 1,2\d\d teams/ }).fill('');
  await page.evaluate(() => { (window as any).__same = true; });

  for (const build of [next, undefined, old]) {
    forts.home = { build };
    await page.evaluate((hash) => window.dispatchEvent(new CustomEvent('workfort:update-available', {
      detail: { service: 'combine', label: 'Combine', version: hash, ui_hash: hash },
    })), build?.manifest.build_id ?? 'none');
  }
  // Longer than typing counts as being busy, and than the wait between two looks: only the unsaved change is left.
  await page.waitForTimeout(8000);
  expect(await page.evaluate(() => (window as any).__same)).toBe(true);
  await expect(unsaved).toContainText('1 unsaved change');
  expect(await builds(page)).toEqual(['old']);
  expect(buildIds(asked)).toEqual([old.manifest.build_id]);

  // Once it is discarded, nothing holds the update up.
  await Promise.all([page.waitForEvent('load'), unsaved.getByRole('button', { name: 'Discard' }).click()]);
  await expect(people(page).getByRole('treeitem').first()).toBeVisible();
});

test('two forts have a build each', async ({ page }) => {
  const [one, two] = [release('one'), release('two')];
  const asked = await serve(page, { home: { build: one }, work: { build: two }, own: { embedded: true, build: release('never') } });
  for (const [fort, mark] of [['home', 'one'], ['work', 'two'], ['home', 'one']] as const) {
    await page.goto(EDITOR(fort));
    await opened(page);
    expect(await builds(page)).toEqual([mark]);
  }
  expect(asked.filter((a) => a.startsWith('home')).join()).not.toContain(two.manifest.build_id);
  expect(asked.filter((a) => a.startsWith('work')).join()).not.toContain(one.manifest.build_id);
  // An embedded fort has the copy in Scope, whatever a Pylon may offer.
  const before = asked.length;
  await page.goto(EDITOR('own'));
  await opened(page);
  expect(await builds(page)).toEqual([]);
  expect(asked).toHaveLength(before);
});

for (const [name, build, text] of [
  ['with other bytes than its hash', () => ({ ...release('bad'), code: `${release('bad').code}//` }), 'arrived from your fort changed or damaged'],
  ['for a newer interface', () => release('bad', { supported_shell_interface_versions: [2] }), 'Update the application.'],
] as const) {
  test(`a build ${name} never runs, and the rest of Scope works`, async ({ page }) => {
    const forts: Record<string, Fort> = { home: { build: build() } };
    await serve(page, forts);
    await page.goto(EDITOR('home'));
    await expect(page.getByText(text)).toBeVisible({ timeout: 20_000 });
    expect(await builds(page)).toEqual([]);
    await expect(people(page)).toHaveCount(0); // Nor is another editor shown in its place.
    await shot(page, `refused-${name.split(' ').at(-1)}`);
    await page.getByRole('link', { name: 'Access' }).click();
    await expect(page.locator('[data-access-service="combine"]')).toBeVisible();
    await page.keyboard.press('Escape');
    forts.home = { build: release('good') };
    await page.getByRole('button', { name: 'Try again' }).click();
    await opened(page);
    expect(await builds(page)).toEqual(['good']);
  });
}

for (const [name, over, text] of [
  ['newer', { built_with_voidable_ui: '999.0.0' }, 'This Fort uses a newer UI version. Some controls may look unusual until the WorkFort application is updated.'],
  ['older', { built_with_voidable_theme: '0.1.0' }, 'This Fort uses an older UI version. Some controls may look unusual until the Fort is updated.'],
  ['unknown', { built_with_voidable_ui: '0.0.0' }, 'This Fort did not report a matching UI version. Some controls may look unusual.'],
] as const) {
  test(`a build with a Voidable that is ${name} runs, with a warning above it`, async ({ page }) => {
    await serve(page, { home: { build: release('skewed', over) } });
    await page.goto(EDITOR('home'));
    await opened(page);
    expect(await builds(page)).toEqual(['skewed']);
    const banner = page.locator('void-banner[data-voidable-skew]');
    await expect(banner).toContainText('UI version mismatch');
    await expect(banner).toContainText(text);
    await shot(page, `skew-${name}`);
  });
}

test('the browser itself refuses a script with another hash', async ({ page }) => {
  const one = release('one');
  let n = 0;
  await serve(page, { home: { build: one } });
  // Right for the check, wrong for the browser's own request after it.
  await page.route((u) => u.pathname.endsWith('/remoteEntry.js') && u.pathname.includes('/shared-ui/'), (r) => {
    n += 1;
    return r.fulfill({ body: n === 1 ? one.code : release('swapped').code, contentType: 'text/javascript', headers: { 'cache-control': 'no-store' } });
  });
  await page.goto(EDITOR('home'));
  await expect(page.getByText('This page didn’t start.')).toBeVisible({ timeout: 20_000 });
  expect(n).toBeGreaterThan(1);
  expect(await builds(page)).toEqual([]);
});

for (const [name, fort, manifests] of [['build', {}, 1], ['Pylon', { pylon: null }, 0]] as const) {
  test(`a connected fort without a ${name} says so, and gets no copy from Scope`, async ({ page }) => {
    const forts: Record<string, Fort> = { home: fort };
    const asked = await serve(page, forts);
    await page.goto(EDITOR('home'));
    await expect(page.getByText('This Fort does not provide Access settings.', { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect(people(page)).toHaveCount(0);
    expect(asked).toHaveLength(manifests);
    await shot(page, `not-delivered-${name}`);
    // The rest of Scope works, Settings too.
    await page.getByRole('link', { name: 'Access' }).click();
    await expect(page.locator('[data-access-service="combine"]')).toBeVisible();
    await page.keyboard.press('Escape');
    forts.home = { build: release('good') };
    await page.getByRole('button', { name: 'Try again' }).click();
    await opened(page);
    expect(await builds(page)).toEqual(['good']);
  });
}

test('a fort that Scope can’t look up gets an error, not the copy in Scope', async ({ page }) => {
  const forts: Record<string, Fort> = { home: { lost: true } };
  await serve(page, forts);
  await page.goto(EDITOR('home'));
  await expect(page.getByText('can’t be reached right now')).toBeVisible({ timeout: 20_000 });
  await expect(people(page)).toHaveCount(0);
  forts.home = { build: release('good') };
  await page.getByRole('button', { name: 'Try again' }).click();
  await opened(page);
  expect(await builds(page)).toEqual(['good']);
});
