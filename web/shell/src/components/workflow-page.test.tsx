import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { renderAtRoute } from '../test-router';
import AppStore from './app-store';
import { catalogOf, exampleApp } from '../lib/app-catalog.fixture';
import { DEFAULT_CATALOG_URL } from '../lib/app-catalog';
import { OFFICIAL_SOURCE_ID } from '../lib/catalog-sources';
import { publish, purchases, scan, simple } from '../lib/workflow.fixture';
import { startPolling, stopPolling } from '../stores/services';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const STORE = new URL(DEFAULT_CATALOG_URL).origin;
const IMPORT = 'POST /forts/home/api/flow/v1/templates/import';
const shown = publish(purchases(), { security_scan: scan() });
const PAGE = '/forts/home/apps?workflow=purchases';

let routes: Record<string, (body?: any) => Response>;
let sent: any[];
let flow: boolean;
let dispose: (() => void) | undefined;

const $ = (sel: string) => document.querySelector<HTMLElement>(sel);
const text = (sel: string) => $(sel)?.textContent?.trim();
const click = (sel: string) => { $(sel)!.dispatchEvent(new CustomEvent('void-click', { detail: {} })); flush(); };
const settle = async () => {
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flush();
  }
};
const open = async (path = PAGE) => {
  await startPolling('home');
  const root = document.createElement('div');
  document.body.append(root);
  const { history, dispose: end } = renderAtRoute(path, () => <AppStore />, root, '/apps/:app?');
  dispose = end;
  await settle();
  return history;
};
const dry = (over: object = {}) => ({ dry_run: true, template_key: 'purchases', entry_digest: shown.entry.entry_digest, bundle_digest: shown.entry.bundle_digest, ...over });

beforeEach(() => {
  sent = [];
  flow = true;
  routes = {
    [`GET ${DEFAULT_CATALOG_URL}`]: () => json({ ...catalogOf([exampleApp()]), workflows: [shown.entry, { name: 'broken' }] }),
    [`GET ${STORE}${shown.entry.bundle_url}`]: () => new Response(shown.file),
    [`GET ${new URL('api/v1/workflows/purchases', DEFAULT_CATALOG_URL).href}`]: () => json({ workflow: { workflow: shown.entry } }),
    'GET /forts/home/api/admin/services': () => json({ services: [] }),
    'GET /forts/home/api/services': () => json({ fort: 'home', services: flow ? [{ name: 'flow', label: 'Workflows', route: '/flow', ui: true, connected: true }] : [], conflicts: [] }),
    'GET /forts/home/api/flow/v1/templates': () => json([]),
    'GET /forts/home/api/flow/v1/instances': () => json([]),
    [IMPORT]: (body) => (body.dry_run ? json(dry()) : json({ ...dry({ dry_run: false }), template: { id: 'tpl_1', key: 'purchases', name: 'Purchases' } }, 201)),
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const key = `${init.method ?? 'GET'} ${url}`;
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    if (key === IMPORT) sent.push(body);
    return routes[key]?.(body) ?? new Response('not found', { status: 404 });
  }));
});
afterEach(() => {
  dispose?.();
  dispose = undefined;
  stopPolling();
  document.body.innerHTML = '';
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('a workflow in the App Store', () => {
  it('is added with one click, bound to the digests that were shown', async () => {
    const history = await open();
    expect(text('[data-action="add-workflow"]')).toBe('Add to your Fort');
    click('[data-action="add-workflow"]');
    await settle();
    const bound = { source_id: OFFICIAL_SOURCE_ID, entry_id: 'purchases', expected_digest: shown.entry.entry_digest, expected_bundle_digest: shown.entry.bundle_digest };
    expect(sent).toEqual([{ ...bound, dry_run: true }, bound]);
    expect(text('[data-workflow-added]')).toBe('Added');
    click('[data-action="set-up"]');
    await settle();
    expect(history.get()).toBe('/forts/home/flow/boards?setup=tpl_1');
  });

  it('tells in place of the button who can add it, or what to update', async () => {
    for (const [status, note] of [[403, 'Ask a Fort admin to add this workflow.'], [404, 'Update Workflows to add this.']] as const) {
      routes[IMPORT] = () => json({}, status);
      await open();
      expect(text('.app-page__actions')).toBe(note);
      expect($('.app-page__actions void-button')).toBeNull();
      // Everything can still be read.
      expect($('[data-workflow-preview]')).not.toBeNull();
      dispose!();
      document.body.innerHTML = '';
    }
  });

  it('asks nothing of a Fort without the Workflows app', async () => {
    flow = false;
    await open();
    expect(text('.app-page__actions')).toBe('This Fort doesn’t have the Workflows app. Ask a Fort admin to add it.');
    expect(sent).toEqual([]);
  });

  it('can try again when Workflows or the store did not answer', async () => {
    const works = routes[IMPORT]!;
    routes[IMPORT] = () => json({}, 500);
    await open();
    expect(text('[data-workflow-problem] .workflow-page__notice > span')).toBe('Workflows is not responding');
    routes[IMPORT] = works;
    click('[data-action="retry"]');
    await settle();
    expect($('[data-workflow-problem]')).toBeNull();
    dispose!();
    document.body.innerHTML = '';

    const file = `GET ${STORE}${shown.entry.bundle_url}`;
    const serve = routes[file]!;
    routes[file] = () => new Response('', { status: 503 });
    await open();
    expect(text('[data-workflow-problem] .workflow-page__notice > span')).toBe('The store can’t be reached. Try again.');
    expect($('[data-action="add-workflow"]')).toBeNull();
    routes[file] = serve;
    click('[data-action="retry"]');
    await settle();
    expect($('[data-workflow-preview]')).not.toBeNull();
    expect($('[data-action="add-workflow"]')).not.toBeNull();
  });

  it('lists what keeps the contract, and says what was left out without blaming the apps', async () => {
    await open('/forts/home/apps?workflows=');
    expect([...document.querySelectorAll('[data-catalog-workflow]')].map((e) => e.getAttribute('data-catalog-workflow'))).toEqual(['purchases']);
    expect($('[data-view="workflows"] [data-catalog-warnings]')!.textContent).toContain('workflows[1] (broken)');
    dispose!();
    document.body.innerHTML = '';
    await open('/forts/home/apps');
    expect($('[data-catalog-app="example-app"]')).not.toBeNull();
    expect($('[data-catalog-warnings]')).toBeNull();
  });

  it('has a page for an unknown workflow and for an empty list', async () => {
    await open('/forts/home/apps?workflow=nothing');
    expect(text('[data-workflow-unknown]')).toBe('Workflow not foundThis workflow is not in the store.');
    dispose!();
    document.body.innerHTML = '';
    routes[`GET ${DEFAULT_CATALOG_URL}`] = () => json(catalogOf([exampleApp()]));
    await open('/forts/home/apps?workflows=');
    expect(text('[data-workflows-empty]')).toBe('No workflows yet');
  });

  it('leaves out the rows that have nothing to tell', async () => {
    const plain = publish(simple('todo', 'To do'));
    routes[`GET ${DEFAULT_CATALOG_URL}`] = () => json({ ...catalogOf([]), workflows: [plain.entry] });
    routes[`GET ${STORE}${plain.entry.bundle_url}`] = () => new Response(plain.file);
    await open('/forts/home/apps?workflow=todo');
    expect([...document.querySelectorAll('[data-workflow-more]')].map((e) => e.getAttribute('data-workflow-more'))).toEqual(['steps']);
    expect(text('[data-security-result]')).toBe('Not checked yet');
  });
});
