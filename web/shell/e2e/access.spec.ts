// SPDX-License-Identifier: Apache-2.0
/**
 * Settings > Access and the permission editor in a real browser, with 960
 * people, 240 agents and 60 teams. Set `ACCESS_SHOTS=<dir>` to save review
 * screenshots.
 */
import { expect, test, type Locator, type Page } from '@playwright/test';
import { answerRead, bundleBody, bundlesBody, FLOW_REFUSAL, flowEntry, flowReport, FORT, HIVE, LONG_VERSION, NEXUS_BASE, nexusEntry, nexusPolicy, nexusReport, nexusSource, serviceEntry } from '../src/access/fixture';
import { saveSettings } from './settings';

const SHOTS = process.env.ACCESS_SHOTS;
const EDITOR = `/forts/${FORT}/access/service/combine`;

async function stub(page: Page, theme: 'dark' | 'light' = 'dark', flow: object = { ...flowEntry, capability_base_paths: {} }): Promise<string[]> {
  const writes: string[] = [];
  await saveSettings(page, { 'wf-theme': theme });
  await page.routeWebSocket(/\/ws\/shell$/, () => {});
  await page.route((u) => u.pathname === '/api/forts', (r) => r.fulfill({ json: [{ name: FORT, local: true, embedded: true }] }));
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
            flow,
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
  // Browsers run at the same time, so each has its own directory.
  await page.screenshot({ path: `${SHOTS}/${test.info().project.name}/${name}.png` });
};
const search = (page: Page, label: string | RegExp) => page.getByRole('searchbox', { name: label });
/** The heading over the counts is seen, right above them, and each entry says its caption and then what its count is. */
const countsAreLabelled = async (tree: Locator, heading: string, unit: RegExp) => {
  const head = tree.locator('xpath=..').getByText(heading, { exact: true });
  await expect(head).toBeInViewport();
  for (const item of await tree.getByRole('treeitem').all()) await expect(item).toHaveAccessibleDescription(unit);
  const [over, count] = [(await head.boundingBox())!, (await tree.locator('void-tree-item-meta').first().boundingBox())!];
  expect(over.y + over.height).toBeLessThanOrEqual(count.y);
  expect(Math.abs(over.x + over.width - (count.x + count.width))).toBeLessThan(8);
};
const CAPABILITIES = /^\D.* (1 capability|(0|[2-9]|\d{2,}) capabilities)$/;
const ACTORS = /^\D.* (1 person or agent|(0|[2-9]|[\d,]{2,}) people and agents)$/;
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
    await expect(page.getByRole('tree', { name: 'Teams, people and agents' }).getByRole('treeitem')).toHaveCount(8);
    await countsAreLabelled(page.getByRole('tree', { name: 'Teams, people and agents' }), 'Capabilities', CAPABILITIES);
    await shot(page, `locked-${theme}`);
    // The first one is selected. An avatar is only for the eye: the name is the entry's, once.
    const people = page.getByRole('tree', { name: 'Teams, people and agents' });
    if (SHOTS) {
      await people.getByRole('treeitem').nth(1).hover();
      await shot(page, `tree-hover-${theme}`);
    }
    await expect(people.locator('void-tree-item > void-avatar')).toHaveCount(8);
    await expect(people.getByRole('img')).toHaveCount(0);

    await search(page, /Search 1,2\d\d teams/).fill('jonas reed');
    await page.getByRole('treeitem', { name: /jonas-reed/ }).click();
    const person = page.getByRole('region', { name: 'Access of jonas-reed' });
    await expect(person).toContainText('repository payments-api');
    await expect(person).toContainText('branch release/*');
    await expect(person).toContainText('Through Payments Core');
    await shot(page, `person-${theme}`);
    // Combine says that the caller may change its policy, but doesn't answer `validate`: nothing offers a change.
    await expect(page.getByText('Combine can’t save changes from this page yet.')).toBeVisible();
    await expect(page.getByRole('button', { name: /Add access|Remove|Change where/ })).toHaveCount(0);
    expect([...new Set(writes)]).toEqual([`POST /forts/${FORT}/api/combine/api/v1/policy/shared/validate`]);

    await page.getByRole('tab', { name: 'Who can do this?' }).click();
    await expect(page.getByRole('heading', { name: /of 1,200 people and agents have/ })).toBeVisible();
    await countsAreLabelled(page.getByRole('tree', { name: 'What gives the access' }), 'People and agents', ACTORS);
    await shot(page, `checker-${theme}`);
    await page.getByRole('tab', { name: 'History' }).click();
    await expect(page.getByRole('heading', { name: 'Version 128' })).toBeVisible();
    await expect(page.getByText('Changed since version 127')).toBeVisible();
    await search(page, /Search 1\d\d versions/).fill(`version ${LONG_VERSION}`);
    await page.getByRole('button').filter({ hasText: `Version ${LONG_VERSION}` }).click();
    // A group with 1,200 new members is one group of lines, shown a page at a time.
    const long = page.getByRole('region', { name: `Version ${LONG_VERSION}` });
    const lines = long.locator('void-diff-line');
    const pager = long.getByRole('group', { name: 'Pages of changes' });
    await expect(long).toContainText('Changed since version 121');
    await expect.poll(async () => {
      if (!(await long.textContent())!.includes('Group all-hands, 1,200 changes')) await pager.getByRole('button', { name: /next/i }).click();
      return lines.count();
    }).toBe(25);
    await expect(long).toContainText('Group all-hands, 1,200 changes');
    const first = (await lines.last().textContent())!;
    await pager.getByRole('button', { name: /next/i }).click();
    await expect(lines.last()).not.toHaveText(first);
    await expect(lines).toHaveCount(25);
    await shot(page, `history-${theme}`);

    await page.goto(`/forts/${FORT}/access/bundles?name=team-lead`);
    await expect(page.getByRole('heading', { name: /^Given to 5\d teams, people and agents$/ })).toBeVisible();
    await shot(page, `bundles-${theme}`);
  });
}

for (const theme of ['dark', 'light'] as const) {
  test(`a service that keeps no history yet says so quietly (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await stub(page, theme);
    await page.route((u) => u.pathname.endsWith('/policy/shared/revisions'), (r) => r.fulfill({ status: 404, body: 'no such route' }));
    await page.goto(EDITOR);
    await page.getByRole('tab', { name: 'History' }).click();
    await expect(page.getByText('Combine doesn’t keep a history here yet.')).toBeVisible();
    await expect(page.locator('void-banner[color="error"]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
    await shot(page, `no-history-${theme}`);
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

for (const theme of ['dark', 'light'] as const) {
  test(`a phone shows the list or the person, with nothing cut off (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await stub(page, theme);
    await page.goto(EDITOR);
    const tree = page.getByRole('tree', { name: 'Teams, people and agents' });
    await expect(tree).toBeVisible();
    expect(await noSideways(page)).toBe(true);
    await countsAreLabelled(tree, 'Capabilities', CAPABILITIES);
    await shot(page, `list-phone-${theme}`);
    await tree.getByRole('treeitem').nth(3).click();
    await expect(tree).toBeHidden();
    expect(await noSideways(page)).toBe(true);
    await shot(page, `person-phone-${theme}`);
    await page.getByRole('button', { name: 'Back to the list' }).click();
    await expect(tree).toBeVisible();
    await page.getByRole('tab', { name: 'Who can do this?' }).click();
    await expect(page.getByRole('heading', { name: /of 1,200/ })).toBeVisible();
    expect(await noSideways(page)).toBe(true);
    const sources = page.getByRole('tree', { name: 'What gives the access' });
    await sources.scrollIntoViewIfNeeded();
    await countsAreLabelled(sources, 'People and agents', ACTORS);
    await shot(page, `checker-phone-${theme}`);
    await page.goto(`/forts/${FORT}/access/bundles?name=team-lead`);
    await expect(page.getByRole('heading', { name: /^Given to 5\d teams, people and agents$/ })).toBeVisible();
    expect(await noSideways(page)).toBe(true);
    await shot(page, `bundles-phone-${theme}`);
  });
}

test('the bundles page shows who has a bundle and what it allows', async ({ page }) => {
  await stub(page);
  await page.goto(`/forts/${FORT}/access/bundles?name=reader`);
  await expect(page.getByText('Every ordinary “read” capability')).toBeVisible();
  await search(page, /Search 1,2\d\d teams/).fill('ada chen');
  await expect(page.getByText(/Role auditor/)).toBeVisible();
});

for (const theme of ['dark', 'light'] as const) {
  test(`a bundle the caller may not change is read-only (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    const writes = await stub(page, theme);
    // Hive leaves a false `can_replace` out.
    await page.route((u) => u.pathname === `${HIVE}/policy/bundles/service-admin`, (r) => r.fulfill({ json: bundleBody('service-admin', false) }));
    await page.goto(`/forts/${FORT}/access/bundles?name=service-admin`);
    const banner = page.getByText('bundle and what it allows, but not change it.');
    const change = page.getByRole('button', { name: /^(Give to|Remove|Create|New)/ });
    await expect(banner).toBeVisible();
    await expect(page.getByText('Combine: Act for another person')).toBeVisible();
    await expect(change).toHaveCount(0);
    await shot(page, `bundle-read-only-${theme}`);
    await search(page, /Search 1,2\d\d teams/).fill('kaia ito');
    await expect(page.getByText('kaia-ito', { exact: true })).toBeVisible();
    await expect(change).toHaveCount(0);
    await search(page, 'Search capabilities in every service').fill('push code');
    const push = page.getByRole('checkbox', { name: /^Push code/ });
    await expect(push).toBeVisible();
    await expect(push).toBeDisabled();
    await push.scrollIntoViewIfNeeded();
    await shot(page, `bundle-read-only-allows-${theme}`);

    // Another bundle has its own answer.
    await page.getByRole('tree', { name: 'Bundle', exact: true }).getByRole('treeitem', { name: /^Reader/ }).click();
    await expect(page.getByRole('button', { name: 'Give to kaia-ito' })).toBeVisible();
    await expect(banner).toHaveCount(0);
    await expect(push).toBeEnabled();
    expect(writes).toEqual([]);
  });
}

interface Write { method: string; path: string; body: any; tag?: string }
async function writable(page: Page, answer: (w: Write) => { status?: number; json?: unknown } | undefined): Promise<Write[]> {
  const writes: Write[] = [];
  await page.route((u) => /\/(policy\/shared|v1\/policy)/.test(u.pathname), (route) => {
    const request = route.request();
    if (request.method() === 'GET') return route.fallback();
    const tag = request.headers()['if-match'];
    const write = { method: request.method(), path: new URL(request.url()).pathname, body: request.postDataJSON(), ...(tag ? { tag } : {}) };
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
  if (SHOTS) {
    await add.getByRole('button', { name: 'Choose someone other than kaia-ito' }).click();
    await add.getByRole('searchbox', { name: 'Who' }).fill('kaia ito');
    const kaia = add.locator('void-list-item', { hasText: 'kaia-ito' }).first();
    await kaia.hover();
    await shot(page, 'picker-hover');
    await kaia.click();
  }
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

for (const [width, height] of [[1280, 700], [390, 844]] as const) {
  test(`a long dialog keeps its actions in view and its list scrolls by itself (${width}x${height})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await stub(page);
    await writable(page, () => ({ json: { report: { valid: true } } }));
    await page.goto(EDITOR);
    await openPerson(page, 'kaia-ito');
    await page.getByRole('button', { name: 'Add access' }).click();
    const add = dialogOf(page, 'Add access to Combine');
    const list = add.locator('.picker-list');
    const body = add.locator('void-dialog-body');
    const cancel = add.getByRole('button', { name: 'Cancel' });
    await expect(list.locator('void-checkbox').first()).toBeVisible();
    await expect(cancel).toBeInViewport({ ratio: 1 });
    await shot(page, `add-top-${width}`);
    expect(await body.evaluate((e) => e.scrollHeight > e.clientHeight)).toBe(true);
    await body.evaluate((e) => { e.scrollTop = e.scrollHeight; });
    await list.evaluate((e) => { e.scrollTop = e.scrollHeight; });
    await expect.poll(() => list.evaluate((e) => e.scrollTop)).toBeGreaterThan(0);
    // The hidden inputs moved with their checkboxes.
    const strays = await list.evaluate((e) => [...e.querySelectorAll('void-checkbox')].filter((box) => {
      const input = (box.shadowRoot ?? box).querySelector('input') ?? box.querySelector('input');
      if (!input) return true;
      const [inner, outer] = [input.getBoundingClientRect(), box.getBoundingClientRect()];
      return inner.top < outer.top - 1 || inner.bottom > outer.bottom + 1;
    }).length);
    expect(strays).toBe(0);
    await expect(cancel).toBeInViewport({ ratio: 1 });
    await shot(page, `add-end-${width}`);
    await cancel.click();
    await expect(add).toBeHidden();
  });
}

for (const theme of ['dark', 'light'] as const) {
  for (const [device, viewport] of [['desktop', { width: 1280, height: 860 }], ['phone', { width: 390, height: 844 }]] as const) {
    test(`a delegated admin saves Flow’s rules, and sees its warnings and refusals (${device}, ${theme})`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await stub(page, theme, flowEntry);
      let late = false;
      const writes = await writable(page, (w) => {
        const report = w.body.draft && flowReport(w.body.draft.policy);
        if (w.path.endsWith('/validate')) return { json: { report } };
        if (late || (report && !report.valid)) return { status: 403, json: { title: 'Forbidden', status: 403, detail: FLOW_REFUSAL } };
        return { json: { saved: true, revision: { revision: '3' }, report } };
      });
      const picture = (name: string) => shot(page, `flow-${name}-${device}-${theme}`);
      const give = async (capability: RegExp) => {
        await page.getByRole('button', { name: 'Add access' }).click();
        const add = dialogOf(page, 'Add access to Flow');
        await expect(add).toContainText('Flow can’t use bundles from Teams yet');
        await add.getByRole('checkbox', { name: capability }).click();
        await picture('add');
        await add.getByRole('button', { name: 'Add 1 capability' }).click();
      };
      await page.goto(`/forts/${FORT}/access/service/flow`);
      await openPerson(page, 'kaia-ito');
      const review = dialogOf(page, 'Review changes to Flow');
      const save = review.getByRole('button', { name: 'Save changes' });

      await give(/^Administer permissions/);
      await page.getByRole('button', { name: 'Review and save' }).click();
      await expect(review).toContainText('You don’t have permission to save this.');
      await expect(review).toContainText('Only policy:super_admin may change who holds a privileged permission (flow:policy:super_admin)');
      await expect(review).not.toContainText('Good to know');
      await expect(save).toBeDisabled();
      expect(await noSideways(page)).toBe(true);
      await picture('refused');
      await review.getByRole('button', { name: 'Keep editing' }).click();
      await page.getByRole('button', { name: 'Remove Administer permissions' }).click();

      await give(/^Read workflow templates/);
      await picture('draft');
      await page.getByRole('button', { name: 'Review and save' }).click();
      await expect(review).toContainText('Rule for kaia-ito: a Flow rule has one scope, so this one is saved as 2 rules');
      await picture('review');
      // Flow has the last word, also when validating found nothing.
      late = true;
      await save.click();
      await expect(review).toContainText('You don’t have permission to save this, so nothing was saved.');
      late = false;
      await save.click();
      await expect(page.getByRole('region', { name: 'Unsaved changes' })).toBeHidden();
      expect(writes.filter((w) => w.method === 'PUT').at(-1)!.body).toMatchObject({
        base_revision: '2',
        draft: { policy: { rules: [{}, {}, { id: 'r-kaia', grants: [{ permission: 'flow:work_item:read' }, { permission: 'flow:template:read' }] }] } },
      });

      await page.getByRole('tab', { name: 'History' }).click();
      await page.getByRole('button').filter({ hasText: 'Version 1' }).click();
      await page.getByRole('button', { name: 'Roll back to this version' }).click();
      const back = dialogOf(page, 'Roll back Flow to version 1');
      await expect(back).toContainText('Read work items: project website');
      await picture('rollback');
      late = true;
      await back.getByRole('button', { name: 'Roll back' }).click();
      await expect(back).toContainText('You don’t have permission to save this, so nothing was saved.');
      await picture('rollback-refused');
      late = false;
      await back.getByRole('button', { name: 'Roll back' }).click();
      await expect(back).toBeHidden();
      expect(writes.filter((w) => w.path.endsWith('/rollback')).at(-1)!.body).toEqual({ revision: '1', base_revision: '2', note: 'Roll back to version 1' });
    });
  }
}

for (const theme of ['dark', 'light'] as const) {
  for (const [device, viewport] of [['desktop', { width: 1280, height: 860 }], ['phone', { width: 390, height: 844 }]] as const) {
    test(`Nexus’s policy is edited as text, with limits and scopes kept (${device}, ${theme})`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await stub(page, theme, nexusEntry);
      let theirs: string | undefined;
      await page.route((u) => u.pathname === NEXUS_BASE, (r) => {
        if (r.request().method() !== 'GET' || !theirs) return r.fallback();
        const { snapshot } = nexusPolicy();
        return r.fulfill({ json: { can_replace: true, snapshot: { ...snapshot, hujson: theirs, revision: { revision: '3', created_by: 'mira-okafor' } } } });
      });
      const writes = await writable(page, (w) => {
        if (w.path.endsWith('/validate')) return { json: { report: nexusReport(w.body.draft) } };
        if (w.path.endsWith('/rollback')) return { json: { saved: true, report: { valid: true } } };
        if (w.body.base_revision === '2') return { status: 409, json: { title: 'Conflict', status: 409, detail: 'stale revision' } };
        return { json: { saved: true, revision: { revision: '4' }, report: { valid: true } } };
      });
      const picture = async (name: string) => {
        expect(await noSideways(page), name).toBe(true);
        await shot(page, `nexus-${name}-${device}-${theme}`);
      };
      await page.goto(`/forts/${FORT}/access/service/nexus`);
      await expect(page.getByText('You can’t change access on this tab')).toBeVisible();
      await expect(page.getByRole('button', { name: /Add access|Remove|Change where/ })).toHaveCount(0);
      for (const name of ['Access', 'Who can do this?', 'History', 'Advanced (HuJSON)']) await expect(page.getByRole('tab', { name })).toBeVisible();
      await picture('access');
      await page.getByRole('tab', { name: 'Who can do this?' }).click();
      await expect(page.getByText('This leaves out settings that only the full policy text has')).toBeVisible();
      await picture('checker');
      await page.getByRole('tab', { name: 'Access', exact: true }).click();
      await page.getByRole('button', { name: 'Open Advanced (HuJSON)' }).click();
      const box = page.getByRole('textbox', { name: 'Policy source' });
      await expect(box).toHaveValue(nexusSource());
      await picture('source');

      await box.fill(nexusSource().replace('"limits"', '"limit"'));
      await page.getByRole('button', { name: 'Check for problems' }).click();
      await expect(page.getByText('Line 15, column 7: unknown key "limit"')).toBeVisible();
      await page.getByRole('button', { name: 'Go to line 15' }).click();
      await expect(box).toBeFocused();
      expect(await box.evaluate((e: HTMLTextAreaElement) => e.value.slice(e.selectionStart, e.selectionEnd))).toContain('"limit": {');
      await picture('problem');

      await box.fill(nexusSource().replace('"vm:launch", ', ''));
      await page.getByRole('button', { name: 'Check for problems' }).click();
      const failed = page.getByText('should be allowed, but is denied');
      await expect(failed).toBeVisible();
      await failed.scrollIntoViewIfNeeded();
      await picture('test-failed');

      const mine = nexusSource().replace('"max_vcpus": 8', '"max_vcpus": 32');
      await box.fill(mine);
      await page.getByRole('button', { name: 'Review and save' }).click();
      const review = dialogOf(page, 'Review changes to Nexus');
      const save = review.getByRole('button', { name: 'Save changes' });
      await expect(review).toContainText('2 tests passed');
      await review.getByRole('textbox', { name: 'Note' }).fill('More cores');
      await picture('review');
      theirs = nexusSource().replace('16GiB', '64GiB');
      await save.click();
      await expect(review).toContainText('Someone else changed this in the meantime');
      await expect(save).toBeDisabled();
      await picture('conflict');
      await review.getByRole('button', { name: 'Load the new version' }).click();
      await expect(page.getByText('mira-okafor saved version 3 while you were editing.')).toBeVisible();
      await expect(box).toHaveValue(mine);
      await expect(page.getByRole('button', { name: 'Review and save' })).toBeDisabled();
      await picture('newer-version');
      await page.getByRole('button', { name: 'Keep my draft and compare' }).click();
      await page.getByRole('button', { name: 'Review and save' }).click();
      await expect(review).toContainText('64GiB');
      await save.click();
      await expect(page.getByRole('region', { name: 'Unsaved changes' })).toBeHidden();
      await expect(review).toBeHidden();
      expect(writes.filter((w) => w.method === 'PUT').map((w) => w.body)).toEqual([
        { draft: { hujson: mine }, base_revision: '2', note: 'More cores' },
        { draft: { hujson: mine }, base_revision: '3' },
      ]);

      await page.getByRole('tab', { name: 'History' }).click();
      await page.getByRole('button').filter({ hasText: 'Version 1' }).click();
      await page.getByRole('button', { name: 'Roll back to this version' }).click();
      const back = dialogOf(page, 'Roll back Nexus to version 1');
      await expect(back).toContainText('"max_vcpus": 4');
      await picture('rollback');
      await back.getByRole('button', { name: 'Roll back' }).click();
      await expect(back).toBeHidden();
      expect(writes.find((w) => w.path.endsWith('/rollback'))!.body).toEqual({ revision: '1', base_revision: '3', note: 'Roll back to version 1' });
    });
  }
  test(`the policy’s text is read-only without permission (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await stub(page, theme, nexusEntry);
    await page.route((u) => u.pathname === NEXUS_BASE, (r) => r.fulfill({ json: nexusPolicy(false) }));
    await page.goto(`/forts/${FORT}/access/service/nexus`);
    await page.getByRole('tab', { name: 'Advanced (HuJSON)' }).click();
    await expect(page.getByRole('textbox', { name: 'Policy source' })).toHaveAttribute('readonly');
    await expect(page.getByRole('button', { name: /Check for problems|Review and save/ })).toHaveCount(0);
    await shot(page, `nexus-read-only-${theme}`);
  });
}

test('saving waits until the service has checked the changes', async ({ page }) => {
  await stub(page);
  await writable(page, () => ({ json: { saved: true, report: { valid: true } } }));
  await page.goto(EDITOR);
  await openPerson(page, 'jonas-reed');
  await page.getByRole('button', { name: 'Remove Manage check secrets' }).click();
  let answer = () => {};
  const held = new Promise<void>((resolve) => { answer = resolve; });
  await page.route((u) => u.pathname.endsWith('/validate'), async (r) => { await held; await r.fulfill({ json: { report: { valid: true } } }); });
  await page.getByRole('button', { name: 'Review and save' }).click();
  const save = page.getByRole('button', { name: 'Save changes' });
  await expect(save).toBeDisabled();
  answer();
  await expect(save).toBeEnabled();
});

test('someone else’s save is never overwritten, and a rollback is its own step', async ({ page }) => {
  await stub(page);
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
  await page.getByRole('button').filter({ hasText: 'Version 126' }).click();
  await page.getByRole('button', { name: 'Roll back to this version' }).click();
  const dialog = dialogOf(page, 'Roll back Combine to version 126');
  await expect(dialog).toContainText('Your 1 unsaved change will be lost.');
  await dialog.getByRole('button', { name: 'Roll back' }).click();
  await expect(dialog).toBeHidden();
  expect(writes.find((w) => w.path.endsWith('/rollback'))!.body).toEqual({ revision: '126', base_revision: '128', note: 'Roll back to version 126' });
});

test('gives, takes and changes a bundle, one update at a time', async ({ page }) => {
  await stub(page);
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
  // This Hive sends no ETag, as before v0.98.0, so no update has an If-Match.
  expect(writes).toEqual([
    { method: 'PUT', path: `${hive}/bundles/reader`, body: expect.objectContaining({ grants: [{ permission: '*:*:read' }, { permission: 'combine:repo:write' }] }) },
    { method: 'POST', path: `${hive}/assignments`, body: { bundle: 'reader', principals: ['kaia-ito'] } },
    { method: 'DELETE', path: `${hive}/assignments/reader-team-support-core`, body: null },
  ]);
});

/**
 * Hive that keeps what it is sent. `before` can change it first, and answer
 * with an error or 'lost': saved, but no answer. As the real one, it has a tag
 * for all bundles, which the shared listing doesn't send. `theirs` saves as
 * another admin.
 */
async function hive(page: Page, before: (w: Write, n: number) => number | 'lost' | undefined) {
  const state = structuredClone(bundlesBody) as { bundles: any[]; assignments: any[] };
  const writes: Write[] = [];
  let revision = 7;
  const headers = () => ({ etag: `"${revision}"` });
  const theirs = (change: () => void) => { change(); revision += 1; };
  await page.route((u) => u.pathname.startsWith(`${HIVE}/policy/`), (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === 'GET') {
      if (path.endsWith('/shared/bundles')) return route.fulfill({ json: state });
      const one = state.bundles.find((b) => path === `${HIVE}/policy/bundles/${b.name}`);
      return route.fulfill({ json: one ? { ...one, can_replace: true, revision } : { bundles: state.bundles }, headers: headers() });
    }
    const write = { method: request.method(), path, body: request.postDataJSON(), tag: request.headers()['if-match'] };
    writes.push(write);
    const refused = before(write, writes.length);
    if (typeof refused === 'number') return route.fulfill({ status: refused, json: { error: 'Hive is busy.' } });
    if (write.tag !== `"${revision}"`) return route.fulfill({ status: 409, json: { detail: 'stale revision' }, headers: headers() });
    revision += 1;
    const id = decodeURIComponent(write.path.split('/').at(-1)!);
    if (write.method === 'PUT') state.bundles = state.bundles.map((b) => (b.name === id ? write.body : b));
    if (write.method === 'POST') state.assignments.push({ ...write.body, id: `new-${writes.length}` });
    if (write.method === 'DELETE') state.assignments = state.assignments.filter((a) => a.id !== id);
    return refused === 'lost' ? route.abort() : route.fulfill({ json: {}, headers: headers() });
  });
  return { state, writes, theirs };
}

test('trying a partly saved change again keeps what someone else changed in between', async ({ page }) => {
  await stub(page);
  const { state, writes, theirs } = await hive(page, (_, n) => {
    if (n !== 2) return undefined;
    // Another admin changes the same bundle and its holders, and then this update fails.
    theirs(() => {
      const reader = state.bundles.find((b) => b.name === 'reader');
      reader.grants = [...reader.grants, { permission: 'combine:issue:write' }];
      state.assignments = [...state.assignments.filter((a) => a.id !== 'reader-team-support-tools'), { id: 'theirs', bundle: 'reader', principals: ['noor-vega'] }];
    });
    return 503;
  });
  const holders = () => state.assignments.filter((a) => a.bundle === 'reader').flatMap((a) => a.principals);
  const were = holders();
  await page.goto(`/forts/${FORT}/access/bundles?name=reader`);
  await search(page, /Search 1,2\d\d teams/).fill('kaia ito');
  await page.getByRole('button', { name: 'Give to kaia-ito' }).click();
  await search(page, /Search 1,2\d\d teams/).fill('support core');
  await page.getByRole('button', { name: 'Remove from Support Core' }).click();
  await page.getByRole('checkbox', { name: /^Push code/ }).click();
  await page.getByRole('button', { name: 'Review and save' }).click();
  const review = dialogOf(page, 'Review changes to bundles');
  await expect(review).toContainText('3 changes');
  await review.getByRole('button', { name: 'Save changes' }).click();
  await expect(review).toContainText('1 of 3 updates were saved. The rest are still here. Hive is busy.');
  await expect(review).not.toContainText('Nothing was saved');
  // Only their own two that hadn't run are left, and nothing of the other admin's.
  await expect(review).toContainText('2 changes');
  await shot(page, 'bundle-partly-saved');
  await review.getByRole('button', { name: 'Save changes' }).click();
  await expect(review).toBeHidden();
  await expect(page.getByRole('region', { name: 'Unsaved changes' })).toBeHidden();
  expect(writes.map((w) => w.method)).toEqual(['PUT', 'POST', 'POST', 'DELETE']);
  expect(state.bundles.find((b) => b.name === 'reader').grants.map((g: any) => g.permission))
    .toEqual(['*:*:read', 'combine:repo:write', 'combine:issue:write']);
  expect(new Set(holders())).toEqual(new Set([
    ...were.filter((p) => p !== 'team:support-core' && p !== 'team:support-tools'), 'noor-vega', 'kaia-ito',
  ]));
});

test('a save starts from what Hive has now, and says so when nothing was saved', async ({ page }) => {
  await stub(page);
  const { state, writes, theirs } = await hive(page, (_, n) => (n === 1 ? 503 : undefined));
  await page.goto(`/forts/${FORT}/access/bundles?name=reader`);
  await page.getByRole('checkbox', { name: /^Push code/ }).click();
  theirs(() => state.bundles.find((b) => b.name === 'reader').grants.push({ permission: 'combine:issue:write' }));
  await page.getByRole('button', { name: 'Review and save' }).click();
  const review = dialogOf(page, 'Review changes to bundles');
  await review.getByRole('button', { name: 'Save changes' }).click();
  await expect(review).toContainText('Nothing was saved. Hive is busy.');
  await review.getByRole('button', { name: 'Save changes' }).click();
  await expect(review).toBeHidden();
  expect(writes).toHaveLength(2);
  expect(state.bundles.find((b) => b.name === 'reader').grants).toHaveLength(3);
});

for (const theme of ['dark', 'light'] as const) {
  test(`a bundle someone else saves at the same time isn’t overwritten (${theme})`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 860 });
    await stub(page, theme);
    const reader = () => state.bundles.find((b) => b.name === 'reader');
    const { state, writes, theirs } = await hive(page, (_, n) => {
      // Between what this save read and its first update, and again before the third.
      if (n === 1) theirs(() => reader().grants.push({ permission: 'combine:issue:write' }));
      if (n === 3) theirs(() => state.assignments.push({ id: 'theirs', bundle: 'reader', principals: ['noor-vega'] }));
      return undefined;
    });
    const allows = () => reader().grants.map((g: any) => g.permission);
    const has = (who: string) => state.assignments.some((a) => a.bundle === 'reader' && a.principals.includes(who));
    await page.goto(`/forts/${FORT}/access/bundles?name=reader`);
    await expect(page.getByRole('searchbox', { name: /Search 1,2\d\d teams/ })).toBeVisible();
    await page.getByRole('checkbox', { name: /^Push code/ }).click();
    await search(page, /Search 1,2\d\d teams/).fill('kaia ito');
    await page.getByRole('button', { name: 'Give to kaia-ito' }).click();
    await page.getByRole('button', { name: 'Review and save' }).click();
    const review = dialogOf(page, 'Review changes to bundles');
    const saveButton = review.getByRole('button', { name: 'Save changes' });
    await saveButton.click();
    await expect(review).toContainText('Someone else changed this in the meantime, so nothing was saved.');
    await expect(review).toContainText('2 changes');
    await expect(saveButton).toBeDisabled();
    expect(allows()).toEqual(['*:*:read', 'combine:issue:write']);
    expect(writes).toHaveLength(1);
    await shot(page, `bundle-conflict-${theme}`);

    // Loading keeps both changes, on top of theirs.
    await review.getByRole('button', { name: 'Load the new version' }).click();
    await expect(review).toBeHidden();
    await expect(page.getByRole('region', { name: 'Unsaved changes' })).toContainText('2 unsaved changes');
    await page.getByRole('button', { name: 'Review and save' }).click();
    await saveButton.click();
    await expect(review).toContainText('Someone else changed this in the meantime. 1 of 2 updates were saved. The rest are still here.');
    await expect(review).not.toContainText('nothing was saved');
    // Only the one that didn't run is left.
    await expect(review).toContainText('1 change in 1 place');
    await expect(review).toContainText('Given to kaia-ito');
    await expect(review).not.toContainText('Push code');
    expect([allows(), has('kaia-ito'), has('noor-vega')]).toEqual([['*:*:read', 'combine:issue:write', 'combine:repo:write'], false, true]);
    await shot(page, `bundle-conflict-partly-${theme}`);

    await review.getByRole('button', { name: 'Load the new version' }).click();
    await expect(page.getByRole('region', { name: 'Unsaved changes' })).toContainText('1 unsaved change');
    await page.getByRole('button', { name: 'Review and save' }).click();
    await saveButton.click();
    await expect(review).toBeHidden();
    await expect(page.getByRole('region', { name: 'Unsaved changes' })).toBeHidden();
    expect([has('kaia-ito'), has('noor-vega')]).toEqual([true, true]);
    expect(writes.map((w) => [w.method, w.tag])).toEqual([['PUT', '"7"'], ['PUT', '"8"'], ['POST', '"9"'], ['POST', '"10"']]);
  });
}

test('an update that was saved without an answer counts as saved', async ({ page }) => {
  await stub(page);
  const { state, writes } = await hive(page, (_, n) => (n === 1 ? 'lost' : undefined));
  await page.goto(`/forts/${FORT}/access/bundles?name=reader`);
  await page.getByRole('checkbox', { name: /^Push code/ }).click();
  await search(page, /Search 1,2\d\d teams/).fill('kaia ito');
  await page.getByRole('button', { name: 'Give to kaia-ito' }).click();
  await page.getByRole('button', { name: 'Review and save' }).click();
  const review = dialogOf(page, 'Review changes to bundles');
  await review.getByRole('button', { name: 'Save changes' }).click();
  await expect(review).toContainText('1 of 2 updates were saved.');
  await review.getByRole('button', { name: 'Save changes' }).click();
  await expect(review).toBeHidden();
  expect(writes.map((w) => w.method)).toEqual(['PUT', 'POST']);
  expect(state.assignments.filter((a) => a.principals[0] === 'kaia-ito')).toHaveLength(1);
});

test('a bundle doesn’t offer a capability that only a rule can give, and lets one be removed', async ({ page }) => {
  await stub(page);
  const { writes } = await hive(page, () => undefined);
  await page.goto(`/forts/${FORT}/access/bundles?name=reader`);
  await search(page, 'Search capabilities in every service').fill('act for another');
  await expect(page.getByRole('checkbox', { name: /Act for another person/ })).toHaveCount(0);
  await expect(page.getByText('only a rule in the service itself can give aren’t listed')).toBeVisible();
  await page.goto(`/forts/${FORT}/access/bundles?name=service-admin`);
  await expect(page.getByText('Combine: Act for another person')).toBeVisible();
  await page.getByRole('button', { name: 'Remove combine:web:act' }).click();
  await page.getByRole('button', { name: 'Review and save' }).click();
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByRole('dialog')).toBeHidden();
  expect(writes[0]!.body.grants.map((g: any) => g.permission)).not.toContain('combine:web:act');
});

test('someone with everything isn’t shown with a capability that has to be added by name', async ({ page }) => {
  await stub(page);
  await writable(page, () => ({ json: { report: { valid: true } } }));
  await page.goto(EDITOR);
  await openPerson(page, 'ada-chen');
  const person = page.getByRole('region', { name: 'Access of ada-chen' });
  await expect(person).toContainText('except those that have to be added by name');
  await page.getByRole('button', { name: 'Add access' }).click();
  const act = dialogOf(page, 'Add access to Combine').getByRole('checkbox', { name: /^Act for another person/ });
  await expect(act).not.toBeChecked();
  await act.click();
  await page.getByRole('button', { name: 'Add 1 capability' }).click();
  await page.getByRole('button', { name: 'Review and save' }).click();
  await expect(dialogOf(page, 'Review changes to Combine')).toContainText('Act for another person: Everywhere (unscoped)');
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
