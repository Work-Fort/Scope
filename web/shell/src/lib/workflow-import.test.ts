import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import contract from '../../../../testdata/proto/contract-tests/flow_template_import_v1.json';
import armory from '../../../../testdata/proto/contract-tests/armory_workflows_v1.json';
import type { CatalogWorkflow } from './app-catalog';
import { addedWorkflows, clearAddedWorkflows, rememberAdded } from './workflow-adds';
import { addWorkflow, checkWorkflow, type Listed } from './workflow-import';

const entry = armory.entries.find((e) => e.id === 'base')!.published;
const listed: Listed = {
  workflow: entry as unknown as CatalogWorkflow,
  source: { id: 'cat_7f3a', name: 'Armory', url: 'https://store.example/catalog.json' },
};
const body = (id: string) => structuredClone(contract.responses.find((r) => r.id === id)!.body) as Record<string, any>;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const PUBLISHED = 'https://store.example/api/v1/workflows/release-approval';
const IMPORT = '/forts/home/api/flow/v1/templates/import';
const TEMPLATES = '/forts/home/api/flow/v1/templates';
const INSTANCES = '/forts/home/api/flow/v1/instances';

let calls: { url: string; init: RequestInit; body?: any }[];
let routes: Record<string, (body?: any) => Response>;
beforeEach(() => {
  calls = [];
  routes = {
    [PUBLISHED]: () => json({ workflow: { workflow: entry } }),
    [IMPORT]: (sent) => (sent.dry_run ? json(body('dry-run')) : json(body('created'), 201)),
    [TEMPLATES]: () => json([]),
    [INSTANCES]: () => json([]),
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    const sent = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, init, body: sent });
    const route = routes[url];
    if (!route) throw new TypeError('offline');
    return route(sent);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });
const imports = () => calls.filter((c) => c.url === IMPORT).map((c) => c.body);
const templateOf = (key: string, id = 'tpl_1') => json([{ id, key, name: 'x' }]);

describe('checkWorkflow', () => {
  it('asks Flow with only the source, the entry and the digests, and adds nothing', async () => {
    expect(await checkWorkflow('home', listed)).toEqual({ kind: 'ready' });
    expect(imports()).toEqual([{
      source_id: 'cat_7f3a', entry_id: 'release-approval', expected_digest: entry.entry_digest, expected_bundle_digest: entry.bundle_digest, dry_run: true,
    }]);
  });

  it('knows a workflow that anybody added, and whether it has a board', async () => {
    routes[TEMPLATES] = () => templateOf('release-approval');
    expect(await checkWorkflow('home', listed)).toEqual({ kind: 'added', templateId: 'tpl_1', setUp: false });
    routes[INSTANCES] = () => json([{ id: 'ins_1', template_id: 'tpl_1', status: 'active' }]);
    expect(await checkWorkflow('home', listed)).toEqual({ kind: 'added', templateId: 'tpl_1', setUp: true });
  });

  it('gives another version a key of its own', async () => {
    routes[IMPORT] = (sent) => json(sent.key_override ? { ...body('dry-run'), template_key: sent.key_override } : { ...body('dry-run-key-taken'), template_key: 'release-approval', key_taken: true });
    routes[TEMPLATES] = () => templateOf('release-approval');
    expect(await checkWorkflow('home', listed)).toEqual({ kind: 'ready', key: 'release-approval-1-2-0' });
    routes[TEMPLATES] = () => templateOf('release-approval-1-2-0', 'tpl_2');
    expect(await checkWorkflow('home', listed)).toEqual({ kind: 'added', templateId: 'tpl_2', setUp: false });
  });

  it.each([
    [403, { code: 'forbidden' }, 'forbidden'],
    [404, {}, 'outdated'], // a Flow without the import
    [405, {}, 'outdated'],
    [404, { code: 'entry_not_found' }, 'gone'],
    [404, { code: 'source_not_approved' }, 'gone'],
    [409, { code: 'entry_digest_mismatch' }, 'changed'],
    [409, { code: 'bundle_digest_mismatch' }, 'changed'],
    [422, { code: 'invalid_bundle' }, 'broken'],
    [422, { code: 'unsupported_flow_version' }, 'outdated'],
    [502, { code: 'source_unavailable' }, 'store'],
    [500, {}, 'flow'],
    [422, { code: 'toString' }, 'flow'],
  ])('reads %i %o as "%s"', async (status, answer, problem) => {
    routes[IMPORT] = () => json(answer, status);
    await expect(checkWorkflow('home', listed)).rejects.toMatchObject({ problem });
  });

  it('refuses an answer about anything else than what was shown', async () => {
    routes[IMPORT] = () => json({ ...body('dry-run'), bundle_digest: `sha256:${'0'.repeat(64)}` });
    await expect(checkWorkflow('home', listed)).rejects.toMatchObject({ problem: 'changed' });
  });
});

describe('addWorkflow', () => {
  it('looks at the entry again, past every cache, and then imports it', async () => {
    expect(await addWorkflow('home', listed, 'other-key')).toMatchObject({ kind: 'added', setUp: false, templateId: body('created').template.id });
    expect(calls[0]).toMatchObject({ url: PUBLISHED, init: { cache: 'no-store', credentials: 'omit', redirect: 'error' } });
    expect(imports()).toEqual([{
      source_id: 'cat_7f3a', entry_id: 'release-approval', expected_digest: entry.entry_digest, expected_bundle_digest: entry.bundle_digest, key_override: 'other-key',
    }]);
  });

  it('sends nothing to Flow when the store has paused, changed or removed it, or doesn’t answer', async () => {
    const now = (over: object) => () => json({ workflow: { workflow: { ...entry, ...over } } });
    for (const [answer, problem] of [
      [now({ security_scan: { status: 'failed', installs_paused: true } }), 'paused'],
      [now({ entry_digest: `sha256:${'1'.repeat(64)}` }), 'changed'],
      [now({ id: 'another' }), 'store'],
      [() => json({}, 404), 'gone'],
      [() => json({}, 500), 'store'],
      [() => new Response('<html>'), 'store'],
      [undefined, 'store'],
    ] as const) {
      if (answer) routes[PUBLISHED] = answer;
      else delete routes[PUBLISHED];
      await expect(addWorkflow('home', listed)).rejects.toMatchObject({ problem });
    }
    expect(imports()).toEqual([]);
  });
});

it('remembers what was added per fort', () => {
  rememberAdded('home', listed, 'tpl_1');
  rememberAdded('home', listed, 'tpl_2');
  expect(addedWorkflows('home')).toEqual([{ source: 'cat_7f3a', entry_digest: entry.entry_digest, template: 'tpl_2' }]);
  expect(addedWorkflows('other')).toEqual([]);
  clearAddedWorkflows('home');
  expect(addedWorkflows('home')).toEqual([]);
});
