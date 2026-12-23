// SPDX-License-Identifier: Apache-2.0
/**
 * Settings > Access and the permission editor in a real browser, with 960
 * people, 240 agents and 60 teams. Set `ACCESS_SHOTS=<dir>` to save review
 * screenshots.
 */
import { expect, test, type Page } from '@playwright/test';
import { answerRead, FORT, serviceEntry } from '../src/access/fixture';

const SHOTS = process.env.ACCESS_SHOTS;
const EDITOR = `/forts/${FORT}/access/service/combine`;

async function stub(page: Page, theme: 'dark' | 'light' = 'dark'): Promise<string[]> {
  const writes: string[] = [];
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), theme);
  await page.routeWebSocket(/\/ws\/shell$/, () => {});
  await page.route((u) => u.pathname === '/api/forts', (r) => r.fulfill({ json: [{ name: FORT, local: true }] }));
  await page.route((u) => u.pathname === '/api/notifications', (r) => r.fulfill({ json: { notifications: [], unread: 0 } }));
  await page.route((u) => u.pathname.startsWith(`/forts/${FORT}/api/`), (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() !== 'GET') writes.push(`${route.request().method()} ${url.pathname}`);
    if (url.pathname === `/forts/${FORT}/api/services`) {
      return route.fulfill({
        json: {
          fort: FORT, conflicts: [],
          services: [
            serviceEntry,
            { name: 'hive', label: 'Hive', route: '/hive', connected: true, ui: true, display: 'nav' },
            { ...serviceEntry, name: 'flow', label: 'Flow', route: '/flow', capability_base_paths: {} },
          ],
        },
      });
    }
    if (url.pathname === `/forts/${FORT}/api/session`) return route.fulfill({ json: { authenticated: true, role: 'user' } });
    const body = route.request().method() === 'GET' ? answerRead(url.pathname + url.search) : undefined;
    return body ? route.fulfill({ json: body }) : route.fulfill({ status: 404, body: 'not stubbed' });
  });
  return writes;
}
const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};
const search = (page: Page, label: string | RegExp) => page.getByRole('searchbox', { name: label });
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth
  && [...document.querySelectorAll('.access-page')].every((e) => e.scrollWidth <= e.clientWidth));

for (const theme of ['dark', 'light'] as const) {
  test(`from Settings to who has access (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    const writes = await stub(page, theme);
    await page.goto(`/forts/${FORT}/access/bundles`);
    await page.getByRole('link', { name: 'Access' }).click();
    await expect(page.locator('[data-access-service="combine"]')).toBeVisible();
    // Flow says that it serves the contract, but not where.
    await expect(page.locator('[data-access-service="flow"]')).toContainText('can’t be opened');
    await shot(page, `settings-${theme}`);
    await page.getByRole('button', { name: 'Open access to Combine' }).click();
    await expect(page).toHaveURL(new RegExp(`${EDITOR}$`));

    await search(page, /Search 1,2\d\d teams/).fill('jonas reed');
    await page.getByRole('treeitem', { name: /jonas-reed/ }).click();
    const person = page.getByRole('region', { name: 'Access of jonas-reed' });
    await expect(person).toContainText('repository payments-api, branch release/*');
    await expect(person).toContainText('Through Payments Core');
    await shot(page, `person-${theme}`);
    // Editing is off in this version, so nothing offers it and nothing is written.
    await expect(page.getByRole('button', { name: /Add access|Remove|Change where/ })).toHaveCount(0);
    expect(writes).toEqual([]);

    await page.getByRole('tab', { name: 'Who can do this?' }).click();
    await expect(page.getByRole('heading', { name: /of 1,200 people and agents have/ })).toBeVisible();
    await shot(page, `checker-${theme}`);
    await page.getByRole('tab', { name: 'History' }).click();
    await expect(page.getByRole('heading', { name: 'Version 128' })).toBeVisible();
    await expect(page.getByText('Changed since version 127')).toBeVisible();
    await shot(page, `history-${theme}`);
  });
}

test('lists stay short and typing stays quick with 1,200 people and agents', async ({ page }) => {
  await stub(page);
  await page.goto(EDITOR);
  const tree = page.getByRole('tree', { name: 'Teams, people and agents' });
  await expect(tree.getByRole('treeitem')).toHaveCount(8);
  await page.getByRole('combobox', { name: 'Show' }).selectOption('all');
  await expect(tree.getByRole('treeitem')).toHaveCount(8);
  const slowest = await search(page, /Search 1,2\d\d teams/).evaluate(async (input: HTMLInputElement) => {
    let max = 0;
    for (const text of ['a', 'an', 'ana', 'an', 'a', 'payments core']) {
      const from = performance.now();
      input.value = text;
      input.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true }));
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r)));
      max = Math.max(max, performance.now() - from);
    }
    return max;
  });
  test.info().annotations.push({ type: 'slowest key press', description: `${Math.round(slowest)} ms` });
  expect(slowest).toBeLessThan(1000);
  await expect(tree.getByRole('treeitem').first()).toContainText('Payments Core');
});

test('a phone shows the list or the person, with nothing cut off', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await stub(page);
  await page.goto(EDITOR);
  const tree = page.getByRole('tree', { name: 'Teams, people and agents' });
  await expect(tree).toBeVisible();
  expect(await noSideways(page)).toBe(true);
  await shot(page, 'list-phone');
  await tree.getByRole('treeitem').nth(3).click();
  await expect(tree).toBeHidden();
  expect(await noSideways(page)).toBe(true);
  await shot(page, 'person-phone');
  await page.getByRole('button', { name: 'Back to the list' }).click();
  await expect(tree).toBeVisible();
  await page.getByRole('tab', { name: 'Who can do this?' }).click();
  await expect(page.getByRole('heading', { name: /of 1,200/ })).toBeVisible();
  expect(await noSideways(page)).toBe(true);
  await shot(page, 'checker-phone');
  await page.goto(`/forts/${FORT}/access/bundles?name=team-lead`);
  await expect(page.getByRole('heading', { name: /^Given to 5\d teams, people and agents$/ })).toBeVisible();
  expect(await noSideways(page)).toBe(true);
  await shot(page, 'bundles-phone');
});

test('the bundles page shows who has a bundle and what it allows', async ({ page }) => {
  await stub(page);
  await page.goto(`/forts/${FORT}/access/bundles?name=reader`);
  await expect(page.getByText('Every ordinary “read” capability')).toBeVisible();
  await search(page, /Search 1,2\d\d teams/).fill('ada chen');
  await expect(page.getByText(/Role auditor/)).toBeVisible();
  await shot(page, 'bundles-dark');
});

// Editing is off until @workfort/proto has `Capability.explicit_only` (src/access/contract.ts). The dev server serves
// that module by itself, so these tests put one in its place that has it.
async function unlock(page: Page) {
  await page.route((u) => u.pathname === '/src/access/contract.ts', (r) => r.fulfill({
    contentType: 'text/javascript',
    body: 'export const readsExplicitOnly = () => true; export const isExplicitOnly = (c) => c.name === "combine:policy:admin";',
  }));
}
interface Write { method: string; path: string; body: any }
async function writable(page: Page, answer: (w: Write) => { status?: number; json?: unknown } | undefined): Promise<Write[]> {
  const writes: Write[] = [];
  await page.route((u) => /\/(policy\/shared|v1\/policy)/.test(u.pathname), (route) => {
    const request = route.request();
    if (request.method() === 'GET') return route.fallback();
    const write = { method: request.method(), path: new URL(request.url()).pathname, body: request.postDataJSON() };
    writes.push(write);
    const { status = 200, json = {} } = answer(write) ?? {};
    return route.fulfill(status === 204 ? { status } : { status, json });
  });
  return writes;
}
/** By its light DOM: the element with the dialog role is in the shadow root, without the text. */
const dialogOf = (page: Page, title: string) => page.locator('void-dialog.access-dialog', { hasText: title });
const openPerson = async (page: Page, name: string) => {
  await search(page, /Search 1,2\d\d teams/).fill(name);
  await page.getByRole('treeitem', { name: new RegExp(name) }).first().click();
};

test('adds, limits, reviews and saves; a refused draft says why', async ({ page }) => {
  await stub(page);
  await unlock(page);
  let refuse = true;
  const writes = await writable(page, (w) => {
    if (w.path.endsWith('/validate')) return { json: { report: { valid: true, comments_dropped: 2 } } };
    if (!refuse) return { json: { saved: true, revision: { revision: '129' }, report: { valid: true } } };
    return {
      status: 422,
      json: { report: { tests: [{ test_name: 'No deleting', principal: 'kaia-ito', permission: 'combine:repo:delete', allowed: true }] } },
    };
  });
  await page.goto(EDITOR);
  await openPerson(page, 'kaia-ito');
  await page.getByRole('button', { name: 'Add access' }).click();
  const add = dialogOf(page, 'Add access to Combine');
  await expect(add).toContainText('Will apply to: Everywhere (unscoped)');
  await add.getByRole('combobox', { name: 'Repository' }).fill('payments-*');
  await expect(add).toContainText('Will apply to: repository payments-*');
  await add.getByRole('checkbox', { name: /^Delete repositories/ }).click();
  await shot(page, 'add');
  await add.getByRole('button', { name: 'Add 1 capability' }).click();
  await expect(page.getByText('Not saved')).toBeVisible();

  // The draft is still there after leaving the page and coming back.
  await page.getByRole('link', { name: 'Access' }).click();
  await page.getByRole('button', { name: 'Open bundles' }).click();
  await expect(page.getByRole('heading', { name: 'Bundles', level: 1 })).toBeVisible();
  await page.goBack();
  await expect(page.getByRole('region', { name: 'Unsaved changes' })).toContainText('1 unsaved change');

  await page.getByRole('button', { name: 'Review and save' }).click();
  const review = dialogOf(page, 'Review changes to Combine');
  await expect(review).toContainText('Delete repositories: repository payments-*');
  await expect(review).toContainText('2 comments in the policy file will be lost');
  await shot(page, 'review');
  await review.getByRole('button', { name: 'Save changes' }).click();
  await expect(review).toContainText('Test “No deleting” fails: kaia-ito gets combine:repo:delete.');
  await expect(review.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await review.getByRole('button', { name: 'Keep editing' }).click();

  refuse = false;
  await page.getByRole('button', { name: 'Review and save' }).click();
  await review.getByRole('textbox', { name: 'Note' }).fill('Clean-up');
  await review.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('region', { name: 'Unsaved changes' })).toBeHidden();
  const put = writes.filter((w) => w.method === 'PUT').at(-1)!;
  expect(put.body).toMatchObject({ base_revision: '128', note: 'Clean-up' });
  expect(put.body.draft.policy.service_settings).toBeUndefined();
  expect(put.body.draft.policy.rules.at(-1)).toEqual({
    principals: ['kaia-ito'], grants: [{ permission: 'combine:repo:delete', scope: { repo: 'payments-*' } }],
  });
});

test('someone else’s save is never overwritten, and a rollback is its own step', async ({ page }) => {
  await stub(page);
  await unlock(page);
  const writes = await writable(page, (w) => (w.method === 'PUT' ? { status: 409, json: { error: 'conflict' } } : w.path.endsWith('/rollback')
    ? { json: { saved: true, revision: { revision: '129' } } } : { json: { report: { valid: true } } }));
  await page.goto(EDITOR);
  await openPerson(page, 'jonas-reed');
  await page.getByRole('button', { name: 'Remove Manage check secrets' }).click();
  await page.getByRole('button', { name: 'Review and save' }).click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('Someone else changed this in the meantime')).toBeVisible();
  await page.getByRole('button', { name: 'Keep editing' }).click();

  await page.getByRole('tab', { name: 'History' }).click();
  await page.getByRole('listitem').filter({ hasText: 'Version 126' }).click();
  await page.getByRole('button', { name: 'Roll back to this version' }).click();
  const dialog = dialogOf(page, 'Roll back Combine to version 126');
  await expect(dialog).toContainText('Your 1 unsaved change will be lost.');
  await dialog.getByRole('button', { name: 'Roll back' }).click();
  await expect(dialog).toBeHidden();
  expect(writes.find((w) => w.path.endsWith('/rollback'))!.body).toEqual({ revision: '126', base_revision: '128', note: 'Roll back to version 126' });
});

test('gives, takes and changes a bundle, one update at a time', async ({ page }) => {
  await stub(page);
  await unlock(page);
  const writes = await writable(page, (w) => ({ status: w.method === 'DELETE' ? 204 : 200 }));
  await page.goto(`/forts/${FORT}/access/bundles?name=reader`);
  await search(page, /Search 1,2\d\d teams/).fill('kaia ito');
  await page.getByRole('button', { name: 'Give to kaia-ito' }).click();
  await search(page, /Search 1,2\d\d teams/).fill('support core');
  await page.getByRole('button', { name: 'Remove from Support Core' }).click();
  // Someone who has it through a role can't lose it here.
  await search(page, /Search 1,2\d\d teams/).fill('ada chen');
  await expect(page.getByText(/Role auditor/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Remove from ada-chen' })).toHaveCount(0);
  await page.getByRole('checkbox', { name: /^Push code/ }).click();
  await page.getByRole('button', { name: 'Review and save' }).click();
  await shot(page, 'bundle-review');
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  const hive = `/forts/${FORT}/api/hive/v1/policy`;
  expect(writes).toEqual([
    { method: 'PUT', path: `${hive}/bundles/reader`, body: expect.objectContaining({ grants: [{ permission: '*:*:read' }, { permission: 'combine:repo:write' }] }) },
    { method: 'POST', path: `${hive}/assignments`, body: { bundle: 'reader', principals: ['kaia-ito'] } },
    { method: 'DELETE', path: `${hive}/assignments/reader-team-support-core`, body: null },
  ]);
});

test('an app can embed the editor from the shell’s remoteEntry.js', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await stub(page);
  await page.goto(`/forts/${FORT}/status`);
  await expect(page.locator('void-page, .shell-layout, main').first()).toBeAttached();
  await page.evaluate(async (fort) => {
    const container = await import(/* @vite-ignore */ `${location.origin}/remoteEntry.js`);
    await container.init({});
    const editor = (await container.get('./permission-editor'))();
    const el = Object.assign(document.createElement('div'), { id: 'embed' });
    document.body.prepend(el);
    editor.mount(el, { fort, service: 'combine' });
    Object.assign(window, { unmountEditor: () => editor.unmount(el) });
  }, FORT);
  const embed = page.locator('#embed');
  await expect(embed.getByRole('heading', { name: 'Set in Combine' })).toBeVisible();
  await expect(embed.getByRole('treeitem')).toHaveCount(8);
  await page.evaluate(() => (window as unknown as { unmountEditor: () => void }).unmountEditor());
  await expect(embed).toBeEmpty();
  expect(errors).toEqual([]);
});
