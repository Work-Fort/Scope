// SPDX-License-Identifier: Apache-2.0
/**
 * Workflows in the App Store in a real browser: the list, a workflow's page
 * with its inert example screens, what it may do, and adding it with one click
 * through the fort's Workflows app. Flow and the store are stubs.
 * Set `APP_STORE_SCREENSHOTS=<dir>` to save review screenshots.
 */
import { expect, test, type Page } from '@playwright/test';
import { ORDER_PROMPT, PROMPT, publish, purchases, scan, simple } from '../src/lib/workflow.fixture';

const FORT = 'home';
const STORE = 'https://store.example.org';
const SHOTS = process.env.APP_STORE_SCREENSHOTS;
const FLOW = `/forts/${FORT}/api/flow/v1`;

const GLYPHS: Record<string, [string, string]> = {
  purchases: ['#be185d', '<path d="M6 7h12l1 13H5zM9 7a3 3 0 0 1 6 0"/>'],
  incidents: ['#b45309', '<path d="M12 4 2.8 20h18.4zM12 10v4.5M12 17.3h.01"/>'],
  teammates: ['#0f766e', '<circle cx="10" cy="8" r="4"/><path d="M3 20a7 7 0 0 1 14 0M19 8v6M16 11h6"/>'],
  review: ['#6d28d9', '<path d="m4 20 1-5L16 4l4 4L9 19zM13.5 6.5l4 4"/>'],
  release: ['#1d4ed8', '<path d="M5 15c-1.500 1.300-2 5-2 5s3.700-.5 5-2M12 15l-3-3a22 22 0 0 1 11-10 22 22 0 0 1-8 13z"/>'],
  bugs: ['#475569', '<path d="M8 9h8v6a4 4 0 0 1-8 0zM9 9a3 3 0 0 1 6 0M4 12h4M16 12h4M5 19l3-2M19 19l-3-2M5 6l3 3M19 6l-3 3"/>'],
};
const icon = (name: string) => {
  const [color, path] = GLYPHS[name] ?? ['#475569', ''];
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 52 52"><rect width="52" height="52" fill="${color}"/><g transform="translate(14 14)" fill="none" stroke="#fff" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${path}</g></svg>`;
};
const iconOf = (name: string) => ({ icon_url: `${STORE}/icons/${name}.svg` });
const passed = { security_scan: scan() };

const main = publish(purchases(), { ...iconOf('purchases'), ...passed });
const others = [
  publish(simple('incidents', 'Incidents'), { ...iconOf('incidents'), version: '5', tagline: 'From the first alarm to the report afterwards', category: 'operations', tags: ['operations', 'agents'] }),
  publish(simple('teammates', 'New teammates'), { ...iconOf('teammates'), version: '2', tagline: 'Everything a new person needs, from laptop to first day', category: 'people', tags: ['people', 'checklist'] }),
  publish(simple('review', 'Design review'), { ...iconOf('review'), version: '4', tagline: 'Show a drawing, get a decision, hand it over', category: 'design', tags: ['design', 'approvals'] }),
  publish(simple('release', 'Release check'), { ...iconOf('release'), version: '1', tagline: 'Agents test a release, a person says go', category: 'development', tags: ['development', 'agents'], author: { name: 'Example company' } }),
  publish(simple('bugs', 'Bug reports'), { ...iconOf('bugs'), version: '7', tagline: 'Sort new reports, fix them, tell the person who asked', category: 'support', tags: ['support', 'agents'], author: { name: 'Sam Rivera' } }),
];

const flowApp = {
  id: 'flow', name: 'flow', label: 'Workflows', version: '0.215.0', tagline: 'Work items, pipelines and approvals', description: 'Work items.', category: 'productivity',
  author: { name: 'WorkFort' }, license: 'Apache-2.0', min_voidable_ui: '0.37.0',
  container: { image: 'ghcr.io/example-org/flow:0.215.0', platforms: ['linux/amd64'], port: 8080 },
};

interface World {
  /** What catalog.json lists, and what the store's API answers for one. */
  published: ReturnType<typeof publish>[];
  /** What the store's API says now, where that differs from the list. */
  now?: Record<string, unknown>;
  apps: unknown[];
  flow: boolean;
  /** May add templates. */
  mayAdd: boolean;
  operator: boolean;
  templates: { id: string; key: string; name: string; entry?: string }[];
  instances: { id: string; template_id: string; status: string }[];
  imports: Record<string, unknown>[];
  /** Every request with an effect, and every one to another place than the stubs. */
  writes: string[];
  foreign: string[];
  requests: string[];
}
const world = (over: Partial<World> = {}): World => ({
  published: [main, ...others], apps: [flowApp], flow: true, mayAdd: true, operator: true,
  templates: [], instances: [], imports: [], writes: [], foreign: [], requests: [], ...over,
});

async function stub(page: Page, w: World, theme: 'dark' | 'light' = 'dark') {
  const open = { 'access-control-allow-origin': '*' };
  await page.addInitScript((t) => localStorage.setItem('wf-theme', t), theme);
  await page.routeWebSocket(/\/ws\//, () => {});
  page.on('request', (r) => {
    const url = new URL(r.url());
    if (!/^https?:$/.test(url.protocol)) return;
    w.requests.push(`${r.method()} ${url.href}`);
    if (url.hostname !== 'localhost' && url.origin !== STORE) w.foreign.push(url.href);
    if (!['GET', 'HEAD', 'OPTIONS'].includes(r.method())) w.writes.push(`${r.method()} ${url.pathname}`);
  });
  await page.route((u) => u.hostname !== 'localhost' && u.origin !== STORE, (r) => r.abort());
  await page.route(`${STORE}/**`, (r) => {
    const { pathname } = new URL(r.request().url());
    if (pathname === '/catalog.json') {
      return r.fulfill({ headers: open, json: { schema_version: 1, updated_at: '2027-01-02T00:00:00Z', apps: w.apps, workflows: w.published.map((p) => p.entry) } });
    }
    if (pathname.startsWith('/icons/')) return r.fulfill({ contentType: 'image/svg+xml', body: icon(pathname.slice(7, -4)) });
    const file = w.published.find((p) => p.entry.bundle_url === pathname);
    if (file) return r.fulfill({ headers: open, contentType: 'application/json', body: file.file });
    const one = w.published.find((p) => pathname === `/api/v1/workflows/${p.entry.id}`);
    return one ? r.fulfill({ headers: open, json: { workflow: { workflow: { ...one.entry, ...w.now } } } }) : r.fulfill({ status: 404, headers: open, json: {} });
  });
  await page.route((u) => u.pathname === '/api/forts', (r) => r.fulfill({ json: [{ name: FORT, local: true }] }));
  await page.route((u) => u.pathname === '/api/notifications', (r) => r.fulfill({ json: { notifications: [], unread: 0 } }));
  await page.route((u) => u.pathname.startsWith(`/forts/${FORT}/api/`), (route) => {
    const req = route.request();
    const { pathname } = new URL(req.url());
    const path = pathname.slice(`/forts/${FORT}/api`.length);
    if (path === '/services') {
      const services = [{ name: 'chat', label: 'Chat', route: '/chat', connected: true, ui: true, display: 'nav' }];
      if (w.flow) services.push({ name: 'flow', label: 'Workflows', route: '/flow', connected: true, ui: false, display: 'nav' });
      return route.fulfill({ json: { fort: FORT, services, conflicts: [] } });
    }
    if (path === '/session') return route.fulfill({ json: { authenticated: true, role: w.operator ? 'admin' : 'user' } });
    if (path === '/theme') return route.fulfill({ status: 204 });
    if (path === '/catalog-sources') return route.fulfill({ json: { catalog_sources: [{ id: 'src_store', name: 'WorkFort', url: `${STORE}/catalog.json` }] } });
    if (path === '/admin/services') {
      if (!w.operator) return route.fulfill({ status: 403, json: { error: 'operator role required' } });
      if (req.method() === 'GET') return route.fulfill({ json: { services: [] } });
      w.flow = true;
      return route.fulfill({ status: 201, json: { id: 'svc_flow', ...req.postDataJSON() } });
    }
    if (pathname === `${FLOW}/templates`) return route.fulfill({ json: w.templates.map(({ id, key, name }) => ({ id, key, name })) });
    if (pathname === `${FLOW}/instances`) return route.fulfill({ json: w.instances });
    if (pathname === `${FLOW}/templates/import`) {
      if (!w.mayAdd) return route.fulfill({ status: 403, json: { title: 'Forbidden' } });
      const sent = req.postDataJSON();
      w.imports.push(sent);
      const published = w.published.find((p) => p.entry.id === sent.entry_id)!.entry;
      if (sent.expected_digest !== published.entry_digest) return route.fulfill({ status: 409, json: { code: 'entry_digest_mismatch' } });
      const key = sent.key_override ?? published.id;
      const there = w.templates.find((t) => t.key === key);
      const answer = { entry_digest: published.entry_digest, bundle_digest: published.bundle_digest, template_key: key };
      const taken = !!there && there.entry !== published.entry_digest;
      if (sent.dry_run) return route.fulfill({ json: { ...answer, dry_run: true, ...(taken && { key_taken: true }) } });
      if (taken) return route.fulfill({ status: 409, json: { code: 'key_taken' } });
      const template = there ?? { id: `tpl_${w.templates.length + 1}`, key, name: String(published.label), entry: published.entry_digest };
      if (!there) w.templates.push(template);
      return route.fulfill({ status: 201, json: { ...answer, template: { id: template.id, key, name: template.name } } });
    }
    return route.fulfill({ status: 404, body: 'not stubbed' });
  });
}

const shot = async (page: Page, name: string) => {
  if (!SHOTS) return;
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};
/** Nothing sticks out sideways. */
const fits = async (page: Page) =>
  expect(await page.locator('.app-store__main').evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);

const LIST = `/forts/${FORT}/apps?workflows=`;
const PAGE = `/forts/${FORT}/apps?workflow=purchases&source=src_store`;
const action = (page: Page, name: string) => page.locator(`[data-view="workflow"] [data-action="${name}"]`);

test('TestWorkflowPreviewNoEffects: looking at a workflow changes and loads nothing', async ({ page }) => {
  const w = world();
  // Everything that a bundle can hold is text, also where it looks like markup.
  const evil = purchases();
  evil.name = '<img src=x onerror=alert(1)>';
  evil.preview_screens[0]!.items[0]!.title = '<script>window.hacked = 1</script>';
  evil.starter_rules[0]!.actions[0]!.wake.prompt = '<a href="https://evil.example/">Click</a> ![x](https://evil.example/x.png)';
  w.published = [publish(evil, { ...iconOf('purchases'), ...passed }), ...others];
  const dialogs: string[] = [];
  page.on('dialog', (d) => { dialogs.push(d.message()); void d.dismiss(); });
  await stub(page, w);
  await page.goto(PAGE);
  await expect(action(page, 'add-workflow')).toHaveText('Add to your Fort');
  await expect(page.locator('.workflow-preview__frame')).toContainText('<script>window.hacked = 1</script>');

  const screens = page.locator('.workflow-screen');
  expect(await screens.count()).toBe(5);
  for (const screen of await screens.all()) await expect(screen).toHaveAttribute('inert', '');
  await expect(page.locator('.workflow-screen').locator('a, button, input, textarea, select, img, iframe, script, form, video, object, [href], [src], [onclick]')).toHaveCount(0);
  for (const name of ['One request', 'New request', 'List', 'Requests']) {
    await page.locator('.workflow-preview__name').getByText(name, { exact: true }).click();
    await expect(page.locator('.workflow-preview__frame')).toHaveAttribute('data-screen', name);
  }
  for (const sub of ['steps', 'permissions', 'instructions']) {
    await page.locator(`[data-workflow-more="${sub}"]`).click();
    await expect(page.locator('.workflow-list').first()).toBeVisible();
    await expect(page.locator('.workflow-list a, .workflow-list img')).toHaveCount(0);
    await page.locator('[data-action="workflow"]').click();
  }
  await expect(action(page, 'add-workflow')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { hacked?: number }).hacked)).toBeUndefined();
  expect(dialogs).toEqual([]);
  expect(w.foreign).toEqual([]);
  // Only dry runs, and none of them more than one per visit of the page.
  expect(w.imports.every((i) => i.dry_run === true)).toBe(true);
  expect(new Set(w.writes)).toEqual(new Set([`POST ${FLOW}/templates/import`]));
  expect(w.templates).toEqual([]);
});

test('every instruction and every action is there before anything is added', async ({ page }) => {
  await stub(page, world());
  await page.goto(PAGE);
  await expect(page.locator('[data-workflow-more="steps"]')).toContainText('Request, Manager, Finance, Ordered');
  await expect(page.locator('[data-workflow-more="permissions"]')).toContainText('Start agents, send messages, run a job');
  await expect(page.locator('[data-workflow-more="instructions"]')).toContainText('2 instructions');
  await page.locator('[data-workflow-more="instructions"]').click();
  expect(await page.locator('[data-instruction] .workflow-list__quote').allTextContents()).toEqual([PROMPT.replace('{{item.title}}', '[title]'), ORDER_PROMPT.replace('{{item.title}}', '[title]').replace('{{shop}}', '[shop]'), 'shop: Example Office']);
  await page.goBack();
  await page.locator('[data-workflow-more="permissions"]').click();
  await expect(page.locator('h1')).toHaveText('What it may do');
  expect(await page.locator('[data-ability] strong').allTextContents()).toEqual(['Start agents', 'Start agents at a set time', 'Send messages in Chat', 'Run a job in Compute']);
  await expect(page.locator('[data-careful] [data-sign="warning"]')).toHaveCount(1);
  await expect(page.locator('[data-careful]')).toHaveAttribute('data-ability', 'submit_job');
  await page.goBack();
  await page.locator('[data-workflow-more="steps"]').click();
  await expect(page.locator('[data-step="Request"]')).toContainText('Please decide about [title]');
  await expect(page.locator('[data-workflow-rules] h2')).toHaveText('Suggested rules');
  await expect(page.locator('[data-rule="order-now"]')).toContainText('When a work item enters a step');
  // No code before somebody asks for it.
  expect(await page.locator('.workflow-list code').count()).toBe(3);
  for (const code of await page.locator('.workflow-list code').all()) await expect(code).toBeHidden();
  await expect(page.getByText('Hide details').first()).toBeHidden();
  await page.locator('[data-step="Request"] summary').click();
  await expect(page.locator('[data-step="Request"]').getByText('Hide details')).toBeVisible();
  await expect(page.locator('[data-step="Request"]').getByText('Show details')).toBeHidden();
  await expect(page.locator('[data-step="Request"] code')).toHaveText('item.fields.price != ""');
  await expect(page.locator('[data-step="Manager"]')).toContainText('Approve → Finance');
  await expect(page.locator('[data-step="Manager"]')).not.toContainText('Finance: Who decides');
});

test('TestWorkflowInstallJourney: one click adds exactly what was shown, and Set up opens Workflows', async ({ page }) => {
  const w = world();
  await stub(page, w);
  await page.goto(LIST);
  await expect(page.locator('[data-catalog-workflow]')).toHaveCount(6);
  await page.locator('[data-workflow-search] input').fill('budget');
  await expect(page.locator('[data-catalog-workflow]')).toHaveCount(1);
  await page.locator('[data-catalog-workflow="purchases"] a').click();
  await action(page, 'add-workflow').click();
  await expect(page.locator('[data-view="workflow"] [data-workflow-added]')).toHaveText('Added');
  await expect(page.locator('void-dialog[open]')).toHaveCount(0);

  const digests = { source_id: 'src_store', entry_id: 'purchases', expected_digest: main.entry.entry_digest, expected_bundle_digest: main.entry.bundle_digest };
  expect(w.imports).toEqual([{ ...digests, dry_run: true }, digests]);
  expect(JSON.stringify(w.imports)).not.toContain('http');

  // Later visits, also of somebody else, still offer to set it up.
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(action(page, 'set-up')).toBeVisible();
  await page.locator('[data-action="all-workflows"]').click();
  await expect(page.locator('[data-catalog-workflow="purchases"] [data-workflow-added]')).toBeVisible();
  await expect(page.locator('[data-workflow-added]')).toHaveCount(1);
  await page.locator('[data-catalog-workflow="purchases"] a').click();
  await action(page, 'set-up').click();
  await expect(page).toHaveURL(new RegExp(`/forts/${FORT}/flow/boards\\?setup=tpl_1$`));

  w.instances.push({ id: 'ins_1', template_id: 'tpl_1', status: 'active' });
  await page.goto(PAGE);
  await expect(action(page, 'open-workflows')).toHaveText('Open in Workflows');
  await expect(action(page, 'set-up')).toHaveCount(0);
});

test('another version goes on a new board, and never updates', async ({ page }) => {
  const w = world({ templates: [{ id: 'tpl_old', key: 'purchases', name: 'Purchases', entry: 'an earlier one' }] });
  await stub(page, w);
  await page.goto(PAGE);
  await expect(action(page, 'add-workflow')).toHaveText('Try on a new board');
  await action(page, 'add-workflow').click();
  await expect(action(page, 'set-up')).toBeVisible();
  expect(w.imports.at(-1)).toMatchObject({ key_override: 'purchases-3' });
  expect(w.templates.map((t) => t.key)).toEqual(['purchases', 'purchases-3']);
});

test('what the store changed or paused since is not added', async ({ page }) => {
  const w = world();
  await stub(page, w);
  await page.goto(PAGE);
  await expect(action(page, 'add-workflow')).not.toHaveAttribute('disabled');
  w.now = { security_scan: scan({ status: 'failed', installs_paused: true }) };
  await action(page, 'add-workflow').click();
  await expect(page.locator('[data-security-warning="paused"]')).toBeVisible();
  await expect(action(page, 'add-workflow')).toHaveAttribute('disabled');
  expect(w.imports.filter((i) => !i.dry_run)).toEqual([]);

  const newer = publish({ ...purchases(), description: 'Newer.' }, { ...iconOf('purchases'), ...passed, version: '4' });
  w.now = undefined;
  await page.reload();
  await expect(action(page, 'add-workflow')).not.toHaveAttribute('disabled');
  w.published = [newer, ...others];
  await action(page, 'add-workflow').click();
  await expect(page.locator('[data-workflow-problem]')).toContainText('This workflow has changed. Look at it again before you add it.');
  expect(w.templates).toEqual([]);
  await action(page, 'reload').click();
  await expect(page.locator('[data-info="version"]')).toContainText('4');
  await action(page, 'add-workflow').click();
  await expect(action(page, 'set-up')).toBeVisible();
  expect(w.imports.at(-1)).toMatchObject({ expected_digest: newer.entry.entry_digest });
});

test('a file that is not the published one is neither shown nor added', async ({ page }) => {
  const w = world({ published: [{ ...main, file: main.file.replace('Never order', 'Always order') }] });
  await stub(page, w);
  await page.goto(PAGE);
  await expect(page.locator('[data-workflow-problem]')).toHaveText('This workflow can’t be shown, so it can’t be added.');
  await expect(page.locator('[data-workflow-preview], [data-action="add-workflow"]')).toHaveCount(0);
  expect(w.imports).toEqual([]);
});

test('a Fort without the Workflows app gets both, or says who can add it', async ({ page }) => {
  const w = world({ flow: false });
  await stub(page, w);
  await page.goto(PAGE);
  await action(page, 'add-with-flow').click();
  for (const name of ['next', 'next', 'add-app']) await page.locator(`.app-store-dialog [data-action="${name}"]`).click();
  await expect(action(page, 'set-up')).toBeVisible();
  await expect(page).toHaveURL(/workflow=purchases/);
  expect(w.templates.map((t) => t.key)).toEqual(['purchases']);

  w.flow = false;
  w.operator = false;
  await page.reload();
  await expect(page.locator('[data-workflow-note]')).toHaveText('This Fort doesn’t have the Workflows app. Ask a Fort admin to add it.');
  await expect(page.locator('.app-page__actions void-button')).toHaveCount(0);
});

for (const theme of ['dark', 'light'] as const) {
  for (const [size, width, height] of [['desktop', 1440, 900], ['phone', 390, 844]] as const) {
    test(`review pictures, ${theme} ${size}`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const w = world({ templates: [{ id: 'tpl_9', key: 'teammates', name: 'New teammates', entry: others[1]!.entry.entry_digest }] });
      await stub(page, w, theme);
      await page.addInitScript(([key, value]) => localStorage.setItem(key!, value!), [
        `workfort:app-store:workflows:${FORT}`, JSON.stringify([{ source: 'src_store', entry_digest: others[1]!.entry.entry_digest, template: 'tpl_9' }]),
      ]);
      const name = (what: string) => `workflow-${what}-${theme}-${size}`;
      await page.goto(LIST);
      await expect(page.locator('[data-catalog-workflow="teammates"] [data-workflow-added]')).toBeVisible();
      await fits(page);
      expect(await page.locator('[data-app-tag]').first().evaluate((el) => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(12);
      await shot(page, name('list'));

      await page.goto(PAGE);
      await expect(action(page, 'add-workflow')).not.toHaveAttribute('disabled');
      await fits(page);
      if (size === 'phone') {
        for (const el of await page.locator('.workflow-more a, .app-page__actions void-button, .workflow-preview__thumb').all()) expect((await el.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        const thumbs = await page.locator('.workflow-preview__thumb').evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().top)));
        expect(new Set(thumbs).size).toBe(2);
      }
      await shot(page, name('page'));
      await page.locator('.workflow-more').scrollIntoViewIfNeeded();
      await shot(page, name('page-more'));
      for (const sub of ['steps', 'permissions', 'instructions']) {
        await page.goto(`${PAGE}&page=${sub}`);
        await expect(page.locator('.workflow-list').first()).toBeVisible();
        await fits(page);
        await shot(page, name(sub));
      }
      await page.goto(`${PAGE}&page=steps`);
      await page.locator('[data-workflow-rules]').scrollIntoViewIfNeeded();
      await shot(page, name('steps-rules'));
      for (const summary of await page.locator('.workflow-list summary').all()) {
        if (size === 'phone') expect((await summary.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        await summary.click();
      }
      await page.locator('h1').scrollIntoViewIfNeeded();
      await shot(page, name('steps-details'));
      await page.locator('[data-workflow-rules]').scrollIntoViewIfNeeded();
      await shot(page, name('steps-details-rules'));

      await page.goto(PAGE);
      await expect(action(page, 'add-workflow')).not.toHaveAttribute('disabled');
      w.now = { entry_digest: `sha256:${'1'.repeat(64)}` };
      await action(page, 'add-workflow').click();
      await expect(page.locator('[data-workflow-problem]')).toBeVisible();
      await fits(page);
      await shot(page, name('changed'));
      w.now = undefined;
      await action(page, 'reload').click();
      await expect(page.locator('[data-workflow-problem]')).toHaveCount(0);
      await action(page, 'add-workflow').click();
      await expect(action(page, 'set-up')).toBeVisible();
      await shot(page, name('added'));

      w.templates = [];
      w.mayAdd = false;
      await page.reload();
      await expect(page.locator('[data-workflow-note]')).toHaveText('Ask a Fort admin to add this workflow.');
      await shot(page, name('may-not-add'));

      w.flow = false;
      await page.reload();
      await expect(action(page, 'add-with-flow')).not.toHaveAttribute('disabled');
      await shot(page, name('without-workflows'));

      w.flow = true;
      w.mayAdd = true;
      w.published = [publish(purchases(), {
        ...iconOf('purchases'),
        security_scan: scan({ status: 'failed', installs_paused: true, findings: [{ code: 'prompt', category: 'instructions', severity: 'SECURITY_SCAN_SEVERITY_CRITICAL', summary: 'An instruction tells an agent to send a key to somebody else.', location: 'Finance' }] }),
      })];
      await page.reload();
      await expect(page.locator('[data-security-warning="paused"]')).toBeVisible();
      await expect(action(page, 'add-workflow')).toHaveAttribute('disabled');
      await shot(page, name('security'));
    });
  }
}
