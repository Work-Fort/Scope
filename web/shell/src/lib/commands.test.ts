import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Svc = {
  name: string;
  connected: boolean;
  enabled: boolean;
  ui: boolean;
  route?: string;
  label?: string;
  commands_path?: string;
  ui_hash?: string;
  version?: string;
};

const state = vi.hoisted(() => ({
  fort: 'home',
  services: [] as Svc[],
  listeners: new Set<() => void>(),
}));

vi.mock('../stores/services', () => ({
  fortName: () => state.fort,
  services: () => state.services,
  subscribeServices: (cb: () => void) => {
    state.listeners.add(cb);
    return () => state.listeners.delete(cb);
  },
}));

const navigate = vi.hoisted(() => vi.fn());
vi.mock('./entities', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./entities')>();
  return { ...actual, navigateEntity: navigate };
});

vi.mock('./version', () => ({ SCOPE_VERSION: 'v0.40.0', SHELL_LIBRARIES: { '@voidable/ui': '0.40.0' } }));

import { DEFAULT_CATALOG_URL } from './app-catalog';
import { catalogOf, exampleApp } from './app-catalog.fixture';
import {
  ARMORY_CATALOG_TTL_MS,
  clearCommandCaches,
  completeCommand,
  executeCommand,
  installCommandBridge,
  listCommands,
  quotasMarkdown,
} from './commands';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

const svc = (name: string, opts: Partial<Svc> = {}): Svc => ({
  name,
  connected: true,
  enabled: true,
  ui: true,
  route: `/${name}`,
  ...opts,
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const POOLS = {
  at: Date.parse('2026-12-18T12:00:00Z'),
  freshForSeconds: 60,
  recommended: 'claude-max',
  pools: [
    {
      provider: 'anthropic',
      account: 'claude-max',
      stale: false,
      windows: [
        {
          label: '5-hour window',
          shortLabel: '5h',
          primary: true,
          percent: 42.5,
          remaining: 57.5,
          lengthSeconds: 18000,
          active: true,
          startedAt: Date.parse('2026-12-18T10:00:00Z'),
          resetsAt: Date.parse('2026-12-18T15:00:00Z'),
          pacePercent: 40,
          paceDelta: 2.5,
          paceStatus: 'on_pace',
        },
        { label: 'Weekly', shortLabel: '7d', percent: 10, active: false },
      ],
    },
    { provider: 'openai', account: 'pro', stale: true, windows: [] },
  ],
};

let fetchMock: ReturnType<typeof vi.fn>;
let routes: Record<string, Handler>;

beforeEach(() => {
  state.fort = 'home';
  state.services = [svc('supply-depot', { ui: false }), svc('flow')];
  state.listeners.clear();
  navigate.mockReset();
  clearCommandCaches();
  routes = {};
  fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
    if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const handler = routes[url];
    if (!handler) return new Response('not found', { status: 404 });
    return handler(url, init);
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const urls = () => fetchMock.mock.calls.map(([url]) => url);
const names = async (opts?: { fort?: string }) => (await listCommands(opts)).map((c) => c.name);

describe('installCommandBridge', () => {
  it('publishes a frozen window.__WORKFORT_COMMANDS__', () => {
    installCommandBridge();
    const bridge = window.__WORKFORT_COMMANDS__!;
    expect(Object.isFrozen(bridge)).toBe(true);
    for (const fn of ['list', 'subscribe', 'complete', 'execute'] as const) {
      expect(typeof bridge[fn]).toBe('function');
    }
    const first = bridge;
    installCommandBridge();
    expect(window.__WORKFORT_COMMANDS__).toBe(first);
  });
});

describe('list', () => {
  it('lists help, quotas (supply-depot without UI), the flow portals (flow with UI) and armory', async () => {
    const list = await listCommands();
    expect(list.map((c) => c.name)).toEqual(['help', 'quotas', 'workitem', 'milestone', 'armory']);
    expect(list[1]).toEqual({
      name: 'quotas',
      description: 'Show subscription pool quotas and pacing',
      usage: '/quotas [--share]',
      service: 'supply-depot',
    });
    expect(list[2]).toEqual({
      name: 'workitem',
      aliases: ['wi'],
      description: 'Jump to a Flow work item',
      usage: '/workitem <id or query>',
      argPlaceholder: 'wi_… or title',
      hasCompletions: true,
      service: 'flow',
    });
  });

  it('hides commands whose service is disconnected or disabled', async () => {
    state.services = [svc('supply-depot', { connected: false }), svc('flow', { enabled: false })];
    expect(await names()).toEqual(['help', 'armory']);
  });

  it('requires flow to have a UI', async () => {
    state.services = [svc('supply-depot', { ui: false }), svc('flow', { ui: false })];
    expect(await names()).toEqual(['help', 'quotas', 'armory']);
  });

  it('returns copies callers cannot use to mutate the registry', async () => {
    const [, , wi] = await listCommands();
    wi.aliases!.push('x');
    wi.name = 'mutated';
    expect((await listCommands())[2]).toMatchObject({ name: 'workitem', aliases: ['wi'] });
  });

  it('fetches the services of another fort', async () => {
    routes['/forts/other/api/services'] = () =>
      json({ fort: 'other', services: [{ name: 'supply-depot', label: 'Supply Depot', route: '/quotas', ui: false, connected: true }] });
    expect(await names({ fort: 'other' })).toEqual(['help', 'quotas', 'armory']);
  });
});

describe('subscribe', () => {
  it('notifies on service updates until unsubscribed', () => {
    installCommandBridge();
    const cb = vi.fn();
    const off = window.__WORKFORT_COMMANDS__!.subscribe(cb);
    for (const l of state.listeners) l();
    expect(cb).toHaveBeenCalledTimes(1);
    off();
    for (const l of state.listeners) l();
    expect(cb).toHaveBeenCalledTimes(1);
  });
});

describe('/help', () => {
  it('summarizes listed commands', async () => {
    const res = await executeCommand('/HELP', '');
    expect(res).toMatchObject({ ok: true, kind: 'markdown', title: 'WorkFort commands' });
    const body = (res as { body: string }).body;
    expect(body).toContain('/help');
    expect(body).toContain('/quotas [--share]');
    expect(body).toContain('/workitem <id or query>');
    expect(body).toContain('/wi');
    expect(body).toContain('Jump to a Flow work item');
  });

  it('leaves out unavailable commands', async () => {
    state.services = [];
    const res = (await executeCommand('help', '')) as { body: string };
    expect(res.body).not.toContain('quotas');
    expect(res.body).not.toContain('workitem');
  });
});

describe('/quotas', () => {
  const URL = '/forts/home/api/supply-depot/v1/pools';

  it('returns the pools unchanged, with fetchedAt and a markdown fallback', async () => {
    routes[URL] = () => json(POOLS);
    const res = await executeCommand('quotas', '--share');
    expect(res).toMatchObject({ ok: true, kind: 'quotas', title: 'Subscription quotas' });
    const q = res as Extract<typeof res, { kind: 'quotas' }>;
    expect(q.data).toEqual(POOLS);
    expect(q.fetchedAt).toBe('2026-12-18T12:00:00.000Z');
    expect('route' in q).toBe(false);
    expect(q.markdown).toContain('anthropic');
    expect(q.markdown).toContain('5h: 42.5% · on_pace · resets 2026-12-18T15:00:00.000Z');
    expect(q.markdown).toContain('7d: 10% · idle');
    expect(q.markdown).toMatch(/openai.*stale/);
    expect(urls()).toEqual([URL]);
  });

  it('links to /quotas when supply-depot has a UI', async () => {
    routes[URL] = () => json(POOLS);
    for (const route of ['/quotas', undefined]) {
      state.services = [svc('supply-depot', { route })];
      expect(await executeCommand('quotas', '')).toMatchObject({ ok: true, route: '/forts/home/quotas' });
    }
    expect(urls()).toEqual([URL, URL]);
  });

  it('falls back to allot on forts that only have the legacy service', async () => {
    const legacy = '/forts/home/api/allot/v1/pools';
    routes[legacy] = () => json(POOLS);
    for (const services of [[svc('allot')], [svc('supply-depot', { connected: false }), svc('allot')]]) {
      state.services = services;
      expect(await names()).toContain('quotas');
      expect(await executeCommand('quotas', '')).toMatchObject({ ok: true, kind: 'quotas', route: '/forts/home/allot' });
    }
    expect(urls()).toEqual([legacy, legacy]);
  });

  it('prefers supply-depot when both are connected', async () => {
    state.services = [svc('allot'), svc('supply-depot', { route: '/quotas' })];
    routes[URL] = () => json(POOLS);
    expect(await executeCommand('quotas', '')).toMatchObject({ ok: true, route: '/forts/home/quotas' });
    expect(urls()).toEqual([URL]);
  });

  it('falls back to now when at is missing or invalid', async () => {
    routes[URL] = () => json({ at: 'nope', pools: [] });
    const before = Date.now();
    const res = (await executeCommand('quotas', '')) as { fetchedAt: string; markdown: string };
    expect(res.fetchedAt).toMatch(/Z$/);
    expect(Date.parse(res.fetchedAt)).toBeGreaterThanOrEqual(before - 1000);
    expect(res.markdown).toContain('No subscription pools');
  });

  it.each([
    [401, 'forbidden'],
    [403, 'forbidden'],
    [502, 'unavailable'],
    [503, 'unavailable'],
    [504, 'unavailable'],
    [500, 'failed'],
    [404, 'failed'],
  ])('maps HTTP %i to %s', async (status, code) => {
    routes[URL] = () => new Response('x', { status });
    expect(await executeCommand('quotas', '')).toMatchObject({ ok: false, code });
  });

  it('maps network errors and invalid JSON to failed', async () => {
    routes[URL] = () => {
      throw new TypeError('network down');
    };
    expect(await executeCommand('quotas', '')).toMatchObject({ ok: false, code: 'failed' });
    routes[URL] = () => new Response('not json', { status: 200 });
    expect(await executeCommand('quotas', '')).toMatchObject({ ok: false, code: 'failed' });
  });

  it('is unavailable when neither supply-depot nor allot is connected', async () => {
    for (const services of [[], [svc('supply-depot', { connected: false }), svc('allot', { connected: false })]]) {
      state.services = services;
      expect(await names()).not.toContain('quotas');
      expect(await executeCommand('quotas', '')).toMatchObject({ ok: false, code: 'unavailable' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('propagates aborts', async () => {
    const ctrl = new AbortController();
    routes[URL] = () => {
      ctrl.abort();
      throw new DOMException('aborted', 'AbortError');
    };
    await expect(executeCommand('quotas', '', { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await expect(executeCommand('quotas', '', { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('uses ctx.fort', async () => {
    routes['/forts/ox/api/services'] = () =>
      json({ fort: 'ox', services: [{ name: 'supply-depot', label: 'Supply Depot', route: '/quotas', ui: false, connected: true }] });
    routes['/forts/ox/api/supply-depot/v1/pools'] = () => json(POOLS);
    expect(await executeCommand('quotas', '', { fort: ' ox ' })).toMatchObject({ ok: true, kind: 'quotas' });
  });
});

describe('quotasMarkdown', () => {
  it('handles garbage input', () => {
    expect(quotasMarkdown(null)).toContain('No subscription pools');
    expect(quotasMarkdown({ pools: [null, { windows: [null] }] })).toContain('pool');
  });

  it('renders idle windows without a 1970 reset timestamp', () => {
    const md = quotasMarkdown({
      pools: [
        {
          provider: 'agy',
          windows: [
            { shortLabel: 'weekly', percent: 0, active: false, resetsAt: 0 },
            { shortLabel: '5h', percent: 0, active: false },
            { shortLabel: 'neg', active: false, resetsAt: -1 },
            { shortLabel: 'none', active: false, resetsAt: null },
            { shortLabel: 'bad', active: false, resetsAt: 'not a time' },
          ],
        },
      ],
    });
    expect(md).not.toContain('1970');
    expect(md).not.toContain('resets');
    expect(md).toContain('  - weekly: 0% · idle');
    expect(md).toContain('  - 5h: 0% · idle');
    expect(md).toContain('  - none: — · idle');
    // Only the malformed window is left out.
    expect(md).not.toContain('bad');
  });

  it('renders real reset timestamps as ISO UTC', () => {
    const ms = Date.UTC(2026, 11, 20, 12, 0, 0);
    const md = quotasMarkdown({
      pools: [
        {
          provider: 'claude',
          windows: [
            { shortLabel: 'num', percent: 42.25, active: true, paceStatus: 'on', resetsAt: ms },
            { shortLabel: 'str', percent: 10, active: true, paceStatus: 'over', resetsAt: String(ms) },
          ],
        },
      ],
    });
    expect(md).toContain('  - num: 42.3% · on · resets 2026-12-20T12:00:00.000Z');
    expect(md).toContain('  - str: 10% · over · resets 2026-12-20T12:00:00.000Z');
  });
});

describe('/workitem', () => {
  const items = (q: string, limit: number) => `/forts/home/api/flow/v1/items?q=${encodeURIComponent(q)}&limit=${limit}`;
  const ITEM = {
    id: 'wi_abc',
    title: 'Fix the thing',
    status: 'in_progress',
    tone: 'info',
    instance_name: 'scope-sdlc',
    url: '/flow/work-items/wi_abc?project_id=p1',
  };

  it('completes with recent items for an empty query', async () => {
    routes[items('', 15)] = () => json({ items: [ITEM, { id: 'wi_def', title: 'Other' }] });
    const out = await completeCommand('wi', '');
    expect(out).toEqual([
      { id: 'wi_abc', label: 'Fix the thing', subtitle: 'wi_abc · scope-sdlc', badge: 'in_progress', tone: 'info' },
      { id: 'wi_def', label: 'Other', subtitle: 'wi_def' },
    ]);
  });

  it('completes a query and navigates to a cached result without another fetch', async () => {
    routes[items('fix', 15)] = () => json({ items: [ITEM] });
    expect(await completeCommand('/WorkItem', 'fix')).toHaveLength(1);
    fetchMock.mockClear();
    const res = await executeCommand('wi', ' wi_abc ');
    expect(res).toEqual({ ok: true, kind: 'navigate', route: '/forts/home/flow/work-items/wi_abc?project_id=p1', shareable: false });
    expect(navigate).toHaveBeenCalledWith('/forts/home/flow/work-items/wi_abc?project_id=p1');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not use another fort’s cached route', async () => {
    routes[items('fix', 15)] = () => json({ items: [ITEM] });
    await completeCommand('wi', 'fix');
    routes['/forts/other/api/services'] = () =>
      json({ fort: 'other', services: [{ name: 'flow', label: 'Flow', route: '/flow', ui: true, connected: true }] });
    routes['/forts/other/api/flow/v1/refs'] = () => json({ refs: {} });
    expect(await executeCommand('wi', 'wi_abc', { fort: 'other' })).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('returns no completions for commands without them or when flow is unavailable', async () => {
    expect(await completeCommand('quotas', '')).toEqual([]);
    expect(await completeCommand('nope', '')).toEqual([]);
    state.services = [svc('flow', { connected: false })];
    expect(await completeCommand('wi', '')).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns no completions on HTTP errors', async () => {
    routes[items('x', 15)] = () => new Response('x', { status: 500 });
    expect(await completeCommand('wi', 'x')).toEqual([]);
  });

  it('resolves a direct ID through POST /v1/refs', async () => {
    routes['/forts/home/api/flow/v1/refs'] = (_url, init) => {
      expect(init.method).toBe('POST');
      expect(JSON.parse(String(init.body))).toEqual({ ids: ['wi_zzz'] });
      return json({ refs: { wi_zzz: { kind: 'work_item', title: 'Z', url: '/flow/work-items/wi_zzz?project_id=p2' } } });
    };
    const res = await executeCommand('workitem', 'wi_zzz');
    expect(res).toEqual({ ok: true, kind: 'navigate', route: '/forts/home/flow/work-items/wi_zzz?project_id=p2', shareable: false });
    expect(navigate).toHaveBeenCalledOnce();
    expect(urls()).toEqual(['/forts/home/api/flow/v1/refs']);
  });

  it('returns not_found for an unresolvable ID', async () => {
    routes['/forts/home/api/flow/v1/refs'] = () => json({ refs: {} });
    expect(await executeCommand('wi', 'wi_missing')).toMatchObject({ ok: false, code: 'not_found' });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('searches free text with limit=1', async () => {
    routes[items('the thing', 1)] = () => json({ items: [{ id: 'wi_q', title: 'The thing' }] });
    const res = await executeCommand('wi', 'the thing');
    expect(res).toEqual({ ok: true, kind: 'navigate', route: '/forts/home/flow/work-items/wi_q', shareable: false });
    expect(urls()).toEqual([items('the thing', 1)]);
  });

  it('returns not_found when free text matches nothing', async () => {
    routes[items('zzz', 1)] = () => json({ items: [] });
    expect(await executeCommand('wi', 'zzz')).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('maps free-text HTTP errors', async () => {
    routes[items('zzz', 1)] = () => new Response('x', { status: 403 });
    expect(await executeCommand('wi', 'zzz')).toMatchObject({ ok: false, code: 'forbidden' });
  });

  it('rejects empty arguments as invalid', async () => {
    expect(await executeCommand('wi', '   ')).toMatchObject({ ok: false, code: 'invalid' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is unavailable when flow has no UI', async () => {
    state.services = [svc('flow', { ui: false })];
    expect(await executeCommand('wi', 'wi_abc')).toMatchObject({ ok: false, code: 'unavailable' });
  });

  it('propagates aborts from complete and execute', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(completeCommand('wi', 'x', { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
    await expect(executeCommand('wi', 'wi_x', { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });

    const mid = new AbortController();
    routes[items('x', 15)] = () => {
      mid.abort();
      throw new DOMException('aborted', 'AbortError');
    };
    await expect(completeCommand('wi', 'x', { signal: mid.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('unknown commands', () => {
  it('returns not_found', async () => {
    expect(await executeCommand('/nope', '')).toMatchObject({ ok: false, code: 'not_found' });
  });
});

describe('/armory', () => {
  const ADMIN = '/forts/home/api/admin/services';
  const notes = { ...exampleApp(), id: 'notes-app', name: 'notes', label: 'Notes', category: 'productivity', tagline: 'Write things', icon_url: 'https://example.org/notes.png' };
  const beacon = { ...exampleApp(), id: 'beacon', name: 'beacon', label: 'Beacon', category: 'operations', tagline: 'Pings hosts' };
  const future = { ...exampleApp(), id: 'future', name: 'future', label: 'Future', category: 'ai', min_scope_version: '9.0.0' };
  const headless = { ...exampleApp(), id: 'worker', name: 'worker', label: 'Worker', category: 'operations' };

  beforeEach(() => {
    state.services = [svc('notes', { route: '/notes' }), svc('worker', { ui: false })];
    routes[DEFAULT_CATALOG_URL] = () => json(catalogOf([notes, beacon, future, headless]));
    routes[ADMIN] = () => json({ error: 'operator role required' }, 403);
  });

  type Armory = Extract<Awaited<ReturnType<typeof executeCommand>>, { kind: 'armory' }>;
  const run = async (args = '') => (await executeCommand('armory', args)) as Armory;

  it('is listed without any services and has no completions', async () => {
    state.services = [];
    const list = await listCommands();
    expect(list.find((c) => c.name === 'armory')).toEqual({
      name: 'armory',
      description: 'Browse the Armory app catalog',
      usage: '/armory [query]',
      argPlaceholder: '[query]',
      service: 'scope',
    });
    expect(await completeCommand('armory', '')).toEqual([]);
  });

  it('returns the catalog with installed state, compatibility and routes', async () => {
    const res = await run();
    expect(res).toMatchObject({ ok: true, kind: 'armory', query: '', storeRoute: '/forts/home/apps' });
    expect(res.categories).toEqual(['ai', 'operations', 'productivity']);
    expect(res.apps.map((a) => a.id)).toEqual(['notes-app', 'beacon', 'future', 'worker']);
    expect(res.apps[0]).toEqual({
      id: 'notes-app',
      name: 'notes',
      label: 'Notes',
      version: '0.1.0',
      tagline: 'Write things',
      category: 'productivity',
      author: 'Example Org',
      license: 'Apache-2.0',
      iconUrl: 'https://example.org/notes.png',
      status: 'installed',
      compatible: true,
      openRoute: '/forts/home/notes',
      installRoute: '/forts/home/apps?install=notes-app',
    });
    expect(res.apps[1]).toMatchObject({ status: 'available', compatible: true });
    expect('openRoute' in res.apps[1]).toBe(false);
    expect('incompatibleReason' in res.apps[1]).toBe(false);
    expect(res.apps[2]).toMatchObject({ compatible: false, status: 'available' });
    expect(res.apps[2].incompatibleReason).toContain('Needs Scope 9.0.0 or later');
    // Installed but headless: no open route.
    expect(res.apps[3]).toMatchObject({ status: 'installed' });
    expect('openRoute' in res.apps[3]).toBe(false);
    expect(res.markdown).toContain('**Notes** — Write things (v0.1.0 · installed)');
    expect(res.markdown).toContain('**Future**');
    expect(res.markdown).toContain('upgrade required');
    expect(res.markdown).toContain('/forts/home/apps');
  });

  it('marks apps registered in Pylon admin (but not in services) as installed', async () => {
    routes[ADMIN] = () => json({ services: [{ id: 'svc_1', name: 'beacon', url: 'http://beacon' }] });
    const res = await run();
    expect(res.apps.find((a) => a.id === 'beacon')).toMatchObject({ status: 'installed' });
    expect('openRoute' in res.apps.find((a) => a.id === 'beacon')!).toBe(false);
  });

  it('filters by query and links the store search', async () => {
    const res = await run('  pings ');
    expect(res.query).toBe('pings');
    expect(res.storeRoute).toBe('/forts/home/apps?q=pings');
    expect(res.apps.map((a) => a.id)).toEqual(['beacon']);
    expect(res.categories).toEqual(['ai', 'operations', 'productivity']);
    expect(res.markdown).toContain('matching “pings”');
    const none = await run('zzz zz');
    expect(none.apps).toEqual([]);
    expect(none.storeRoute).toBe('/forts/home/apps?q=zzz%20zz');
    expect(none.markdown).toContain('No apps match.');
  });

  it('caches the catalog briefly but reads installed state live', async () => {
    await run();
    state.services = [];
    const res = await run();
    expect(urls().filter((u) => u === DEFAULT_CATALOG_URL)).toHaveLength(1);
    expect(res.apps[0].status).toBe('available');

    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + ARMORY_CATALOG_TTL_MS + 1);
    await run();
    spy.mockRestore();
    expect(urls().filter((u) => u === DEFAULT_CATALOG_URL)).toHaveLength(2);
  });

  it('reports an unavailable catalog and does not cache the failure', async () => {
    routes[DEFAULT_CATALOG_URL] = () => new Response('x', { status: 500 });
    expect(await executeCommand('armory', '')).toMatchObject({ ok: false, code: 'unavailable' });
    routes[DEFAULT_CATALOG_URL] = () => json(catalogOf([beacon]));
    expect((await run()).apps).toHaveLength(1);
  });

  it('encodes the fort in routes', async () => {
    routes['/forts/my%20fort/api/services'] = () => json({ fort: 'my fort', services: [] });
    const res = (await executeCommand('armory', 'Pings', { fort: 'my fort' })) as Armory;
    expect(res.storeRoute).toBe('/forts/my%20fort/apps?q=Pings');
    expect(res.apps[0].installRoute).toBe('/forts/my%20fort/apps?install=beacon');
  });

  it('propagates aborts', async () => {
    const ctrl = new AbortController();
    routes[ADMIN] = () => {
      ctrl.abort();
      throw new DOMException('aborted', 'AbortError');
    };
    await expect(executeCommand('armory', '', { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('constellation portals', () => {
  beforeEach(() => {
    state.services = [svc('flow'), svc('hive'), svc('combine'), svc('nexus')];
  });

  it('lists every portal when its service is connected with a UI', async () => {
    expect(await names()).toEqual(['help', 'workitem', 'milestone', 'doc', 'agent', 'repo', 'pr', 'job', 'vm', 'armory']);
    const list = await listCommands();
    expect(list.find((c) => c.name === 'milestone')).toMatchObject({ aliases: ['ms'], hasCompletions: true, service: 'flow' });
    expect(list.find((c) => c.name === 'doc')).toMatchObject({ aliases: ['memory'], hasCompletions: true, service: 'hive' });
  });

  it.each([
    ['flow', ['workitem', 'milestone']],
    ['hive', ['doc', 'agent']],
    ['combine', ['repo', 'pr']],
    ['nexus', ['job', 'vm']],
  ])('gates the %s portals on connected && ui', async (service, cmds) => {
    for (const opts of [{ connected: false }, { ui: false }]) {
      state.services = [svc(service, opts)];
      const listed = await names();
      for (const c of cmds) {
        expect(listed).not.toContain(c);
        expect(await completeCommand(c, '')).toEqual([]);
        expect(await executeCommand(c, 'x')).toMatchObject({ ok: false, code: 'unavailable' });
      }
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('/milestone', () => {
    const URL = '/forts/home/api/flow/v1/milestones';
    beforeEach(() => {
      routes[URL] = () =>
        json([
          { id: 'ms_1', name: 'GA launch', status: 'active' },
          { id: 'ms_2', name: 'Beta', status: 'planned' },
          { id: 'ms_3', name: 'Alpha', status: 'completed' },
        ]);
    });

    it('filters on name and id, keeping server order', async () => {
      expect(await completeCommand('ms', '')).toHaveLength(3);
      expect(await completeCommand('ms', 'beta')).toEqual([{ id: 'ms_2', label: 'Beta', subtitle: 'ms_2', badge: 'planned' }]);
      expect((await completeCommand('milestone', 'MS_3')).map((c) => c.id)).toEqual(['ms_3']);
    });

    it('caps completions at 15', async () => {
      routes[URL] = () => json({ milestones: Array.from({ length: 30 }, (_, i) => ({ id: `ms_${i}`, name: `M${i}` })) });
      expect(await completeCommand('ms', '')).toHaveLength(15);
    });

    it('navigates by name or id and falls back like /workitem', async () => {
      expect(await executeCommand('ms', 'ga')).toEqual({ ok: true, kind: 'navigate', route: '/forts/home/flow/milestones/ms_1', shareable: false });
      expect(navigate).toHaveBeenLastCalledWith('/forts/home/flow/milestones/ms_1');
      expect(await executeCommand('ms', 'ms_3')).toMatchObject({ route: '/forts/home/flow/milestones/ms_3' });
      expect(await executeCommand('ms', '  ')).toMatchObject({ ok: false, code: 'invalid' });
      expect(await executeCommand('ms', 'nope')).toMatchObject({ ok: false, code: 'not_found' });
    });

    it('navigates to a completed item from the cache', async () => {
      await completeCommand('ms', 'beta');
      fetchMock.mockClear();
      expect(await executeCommand('ms', 'ms_2')).toMatchObject({ route: '/forts/home/flow/milestones/ms_2' });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('/doc', () => {
    const docs = (q: string, limit: number) => `/forts/home/api/hive/v1/documents?q=${encodeURIComponent(q)}&limit=${limit}`;
    const DOC = { id: 'doc_a1', kind: 'memory', title: 'Policy', subtitle: 'team memory', status: 'active', tone: 'info', url: '/hive/documents/doc_a1', updated_at: '2026-12-18T00:00:00Z' };

    it('maps server search results', async () => {
      routes[docs('pol', 15)] = () => json({ items: [DOC] });
      expect(await completeCommand('memory', ' pol ')).toEqual([
        { id: 'doc_a1', label: 'Policy', subtitle: 'team memory', badge: 'active', tone: 'info' },
      ]);
      fetchMock.mockClear();
      expect(await executeCommand('doc', 'doc_a1')).toMatchObject({ route: '/forts/home/hive/documents/doc_a1' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('resolves a doc_ ID through POST /v1/refs before searching', async () => {
      routes['/forts/home/api/hive/v1/refs'] = (_u, init) => {
        expect(JSON.parse(String(init.body))).toEqual({ ids: ['doc_zz'] });
        return json({ refs: { doc_zz: { kind: 'doc', title: 'Z', url: '/hive/documents/doc_zz' } } });
      };
      expect(await executeCommand('doc', 'doc_zz')).toMatchObject({ route: '/forts/home/hive/documents/doc_zz' });
      expect(urls()).toEqual(['/forts/home/api/hive/v1/refs']);
    });

    it('falls back to search when refs miss, and searches free text with limit=1', async () => {
      routes['/forts/home/api/hive/v1/refs'] = () => json({ refs: {} });
      routes[docs('doc_a1', 1)] = () => json({ items: [DOC] });
      expect(await executeCommand('doc', 'doc_a1')).toMatchObject({ route: '/forts/home/hive/documents/doc_a1' });
      routes[docs('policy', 1)] = () => json({ items: [{ id: 'doc_b2', title: 'Policy' }] });
      expect(await executeCommand('doc', 'policy')).toMatchObject({ route: '/forts/home/hive/documents/doc_b2' });
      routes[docs('none', 1)] = () => json({ items: [] });
      expect(await executeCommand('doc', 'none')).toMatchObject({ ok: false, code: 'not_found' });
    });
  });

  describe('/agent', () => {
    beforeEach(() => {
      routes['/forts/home/api/hive/v1/agents'] = () =>
        json({
          agents: [
            { ID: 'agt_1', Name: 'scope-dev', AssignedRole: 'developer', Project: 'scope', LeaseExpiresAt: '0001-01-01T00:00:00Z' },
            { id: 'agt_2', name: 'flow-lead', assigned_role: 'lead', project: 'flow' },
          ],
        });
    });

    it('reads Go and snake_case field names, and filters on name, id, role and project', async () => {
      expect(await completeCommand('agent', 'lead')).toEqual([
        { id: 'agt_2', label: 'flow-lead', subtitle: 'agt_2 · lead · flow' },
      ]);
      expect((await completeCommand('agent', 'DEVELOPER')).map((c) => c.id)).toEqual(['agt_1']);
      expect((await completeCommand('agent', 'scope')).map((c) => c.id)).toEqual(['agt_1']);
      expect(await executeCommand('agent', 'scope-dev')).toMatchObject({ route: '/forts/home/hive/agents/agt_1' });
    });
  });

  describe('/repo', () => {
    beforeEach(() => {
      routes['/forts/home/api/combine/api/v1/repos'] = () =>
        json([
          { name: 'work-fort/scope', description: 'App shell', project_name: 'scope', default_branch: 'master' },
          { name: 'flow', description: '', project_name: 'Flow project', default_branch: 'main' },
        ]);
    });

    it('filters and maps repositories', async () => {
      expect(await completeCommand('repo', 'shell')).toEqual([
        { id: 'work-fort/scope', label: 'work-fort/scope', subtitle: 'App shell', badge: 'master' },
      ]);
      expect(await completeCommand('repo', 'flow project')).toEqual([
        { id: 'flow', label: 'flow', subtitle: 'Flow project', badge: 'main' },
      ]);
    });

    it('encodes the repo per / segment', async () => {
      expect(await executeCommand('repo', 'work-fort/scope')).toEqual({ ok: true, kind: 'navigate', route: '/forts/home/combine/repos/work-fort/scope', shareable: false });
      routes['/forts/home/api/combine/api/v1/repos'] = () => json({ repos: [{ name: 'a b/c?d' }] });
      clearCommandCaches();
      expect(await executeCommand('repo', 'a b')).toMatchObject({ route: '/forts/home/combine/repos/a%20b/c%3Fd' });
    });
  });

  describe('/pr', () => {
    const LIST = '/forts/home/api/combine/api/v1/pulls?status=open&limit=50';
    const PR = { repo: 'work-fort/scope', number: 42, title: 'Add armory', source_branch: 'feat/a', target_branch: 'master', author: 'scope-dev', status: 'open' };

    it('filters on repo, #number, title, branches and author', async () => {
      routes[LIST] = () => json({ pulls: [PR, { ...PR, repo: 'flow', number: 7, title: 'Other', author: 'flow-dev', source_branch: 'fix/b' }] });
      expect(await completeCommand('pr', '#42')).toEqual([
        { id: 'work-fort/scope#42', label: '#42 Add armory', subtitle: 'work-fort/scope · feat/a → master', badge: 'open' },
      ]);
      expect((await completeCommand('pr', 'fix/b')).map((c) => c.id)).toEqual(['flow#7']);
      expect((await completeCommand('pr', 'flow-dev')).map((c) => c.id)).toEqual(['flow#7']);
      fetchMock.mockClear();
      expect(await executeCommand('pr', 'flow#7')).toMatchObject({ route: '/forts/home/combine/repos/flow/pulls/7' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('looks up <repo>#<number> directly (closed PRs too)', async () => {
      routes['/forts/home/api/combine/api/v1/repos/work-fort/scope/pulls/3'] = () => json({ number: 3, title: 'Add armory', status: 'merged', author: { id: 'u1', username: 'scope-dev' } });
      expect(await executeCommand('pr', 'work-fort/scope#3')).toEqual({
        ok: true,
        kind: 'navigate',
        route: '/forts/home/combine/repos/work-fort/scope/pulls/3',
        shareable: false,
      });
      expect(urls()).toEqual(['/forts/home/api/combine/api/v1/repos/work-fort/scope/pulls/3']);
    });

    it('falls back to the open list when the direct lookup misses', async () => {
      routes[LIST] = () => json([]);
      expect(await executeCommand('pr', 'nope#9')).toMatchObject({ ok: false, code: 'not_found' });
      expect(urls()).toEqual(['/forts/home/api/combine/api/v1/repos/nope/pulls/9', LIST]);
    });
  });

  describe('/job', () => {
    const LIST = '/forts/home/api/nexus/v1/jobs?limit=50';
    const JOB = { id: 'job_1', owner: 'showrunner', state: 'running', spec: { kind: 'render', labels: { gpu: 'a100' } } };

    it('filters on id, owner, state, kind, lane and labels', async () => {
      routes[LIST] = () => json({ jobs: [JOB, { id: 'job_2', owner: 'ci', state: 'done', spec: { lane: 'build' } }] });
      expect(await completeCommand('job', 'a100')).toEqual([{ id: 'job_1', label: 'job_1', subtitle: 'showrunner · render', badge: 'running' }]);
      expect(await completeCommand('job', 'build')).toEqual([{ id: 'job_2', label: 'job_2', subtitle: 'ci · build', badge: 'done' }]);
    });

    it('looks up an ID directly, then falls back to the list', async () => {
      routes['/forts/home/api/nexus/v1/jobs/job_9'] = () => json({ job: { id: 'job_9' } });
      expect(await executeCommand('job', 'job_9')).toMatchObject({ route: '/forts/home/nexus/jobs/job_9' });
      routes[LIST] = () => json({ jobs: [JOB] });
      expect(await executeCommand('job', 'showrunner')).toMatchObject({ route: '/forts/home/nexus/jobs/job_1' });
      expect(urls()).toContain('/forts/home/api/nexus/v1/jobs/showrunner');
      expect(await executeCommand('job', 'running render')).toMatchObject({ ok: false, code: 'not_found' });
    });
  });

  describe('/vm', () => {
    const LIST = '/forts/home/api/nexus/v1/vms';
    const VM = { id: 'vm_1', name: 'builder', node_id: 'node-a', ip: '10.0.0.5', owner: 'ci', tags: ['gpu'], state: 'running', draining: false };

    it('filters on name, id, node_id, owner and tags', async () => {
      routes[LIST] = () => json([VM, { id: 'vm_2', node_id: 'node-b', runtime: 'firecracker', state: 'running', draining: true }]);
      expect(await completeCommand('vm', 'gpu')).toEqual([{ id: 'vm_1', label: 'builder', subtitle: 'node-a · 10.0.0.5 · ci', badge: 'running' }]);
      expect(await completeCommand('vm', 'node-b')).toEqual([{ id: 'vm_2', label: 'vm_2', subtitle: 'node-b · firecracker', badge: 'draining' }]);
    });

    it('looks up an ID or name directly and routes by the returned id', async () => {
      routes['/forts/home/api/nexus/v1/vms/builder'] = () => json(VM);
      expect(await executeCommand('vm', 'builder')).toMatchObject({ route: '/forts/home/nexus/vms/vm_1' });
      expect(urls()).toEqual(['/forts/home/api/nexus/v1/vms/builder']);
    });
  });

  it('propagates aborts from portal complete and execute', async () => {
    const ctrl = new AbortController();
    routes['/forts/home/api/nexus/v1/vms'] = () => {
      ctrl.abort();
      throw new DOMException('aborted', 'AbortError');
    };
    await expect(completeCommand('vm', 'x', { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });

    const mid = new AbortController();
    routes['/forts/home/api/nexus/v1/jobs/job_x'] = () => {
      mid.abort();
      throw new DOMException('aborted', 'AbortError');
    };
    await expect(executeCommand('job', 'job_x', { signal: mid.signal })).rejects.toMatchObject({ name: 'AbortError' });

    const pre = new AbortController();
    pre.abort();
    await expect(executeCommand('pr', 'a#1', { signal: pre.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('service command manifests', () => {
  const MANIFEST = '/forts/home/api/beacon/v1/commands';
  const beacon = (opts: Partial<Svc> = {}) => svc('beacon', { label: 'Beacon', commands_path: '/v1/commands', ui_hash: 'h1', ...opts });
  const manifest = (commands: unknown[]) => () => json({ version: 1, commands });
  const status = {
    name: 'status',
    description: 'Show Beacon status',
    usage: '/status [host]',
    action: { kind: 'markdown', title: 'Beacon', body: 'All hosts up' },
  };

  /** Lists, waits for pending manifest fetches, lists again. */
  async function settledList(opts?: { fort?: string }) {
    await listCommands(opts);
    await executeCommand('help', '', opts); // awaits pending manifests
    return listCommands(opts);
  }

  beforeEach(() => {
    state.services = [beacon()];
    routes[MANIFEST] = manifest([status]);
  });

  it('fetches only advertised, valid commands_path of connected, enabled services', async () => {
    state.services = [
      beacon(),
      svc('quiet'),
      svc('off', { commands_path: '/v1/commands', connected: false }),
      svc('disabled', { commands_path: '/v1/commands', enabled: false }),
      svc('evil', { commands_path: '/v1/../admin' }),
      svc('evil2', { commands_path: '/v1/%2e%2e/admin' }),
      svc('evil3', { commands_path: '//evil.example/x' }),
      svc('evil4', { commands_path: '/v1/commands?x=1' }),
    ];
    await settledList();
    expect(urls()).toEqual([MANIFEST]);
  });

  it('lists declared commands with serviceLabel and no completions, after the fetch settles', async () => {
    installCommandBridge();
    const cb = vi.fn();
    const off = window.__WORKFORT_COMMANDS__!.subscribe(cb);
    expect(await names()).not.toContain('status');
    await vi.waitFor(() => expect(cb).toHaveBeenCalled());
    off();
    const list = await listCommands();
    expect(list.find((c) => c.service === 'beacon')).toEqual({
      name: 'status',
      description: 'Show Beacon status',
      usage: '/status [host]',
      service: 'beacon',
      serviceLabel: 'Beacon',
      hasCompletions: false,
    });
    expect(await completeCommand('status', '')).toEqual([]);
  });

  it('caches per (fort, service, commands_path, ui_hash || version)', async () => {
    await settledList();
    await settledList();
    expect(urls()).toEqual([MANIFEST]);

    state.services = [beacon({ ui_hash: 'h2' })];
    await settledList();
    expect(urls()).toHaveLength(2);

    state.services = [beacon({ ui_hash: undefined, version: 'v1' })];
    await settledList();
    state.services = [beacon({ ui_hash: undefined, version: 'v1' })];
    await settledList();
    expect(urls()).toHaveLength(3);

    routes['/forts/home/api/beacon/ui/commands.json'] = manifest([status]);
    state.services = [beacon({ ui_hash: undefined, version: 'v1', commands_path: '/ui/commands.json' })];
    await settledList();
    expect(urls().at(-1)).toBe('/forts/home/api/beacon/ui/commands.json');

    expect(urls()).toHaveLength(4);

    // Another fort has its own cache entry.
    routes['/forts/other/api/services'] = () =>
      json({ services: [{ name: 'beacon', label: 'Beacon', route: '/beacon', ui: true, connected: true, commands_path: '/v1/commands', ui_hash: 'h1' }] });
    routes['/forts/other/api/beacon/v1/commands'] = manifest([status]);
    const other = await settledList({ fort: 'other' });
    expect(other.map((c) => c.name)).toContain('status');
    expect(urls().filter((u) => u === '/forts/other/api/beacon/v1/commands')).toHaveLength(1);
  });

  it('invalidates on services_changed and disconnect', async () => {
    installCommandBridge();
    const off = window.__WORKFORT_COMMANDS__!.subscribe(() => {});
    await settledList();
    expect(await names()).toContain('status');

    state.services = [beacon({ connected: false })];
    for (const l of state.listeners) l();
    expect(await names()).not.toContain('status');

    // Reconnecting refetches (the entry was dropped).
    state.services = [beacon()];
    for (const l of state.listeners) l();
    await vi.waitFor(() => expect(urls()).toHaveLength(2));
    off();
  });

  it('isolates errors per service and retries a failed fetch later', async () => {
    state.services = [beacon(), svc('broken', { label: 'Broken', commands_path: '/v1/commands' })];
    routes['/forts/home/api/broken/v1/commands'] = () => new Response('boom', { status: 500 });
    await settledList();
    expect(await names()).toContain('status');
    await settledList();
    expect(urls().filter((u) => u.includes('broken'))).toHaveLength(1);
  });

  it.each([
    ['too large', () => new Response(JSON.stringify({ version: 1, commands: [status], pad: 'x'.repeat(64 * 1024) }))],
    ['not JSON', () => new Response('nope')],
    ['wrong version', () => json({ version: 2, commands: [status] })],
    ['404', () => new Response('', { status: 404 })],
  ])('ignores a manifest that is %s', async (_label, handler) => {
    routes[MANIFEST] = handler;
    await settledList();
    expect(await names()).not.toContain('status');
  });

  it('runs static markdown with manifest shareability', async () => {
    routes[MANIFEST] = manifest([status, { ...status, name: 'secret', shareable: false }]);
    await settledList();
    expect(await executeCommand('status', '')).toEqual({ ok: true, kind: 'markdown', title: 'Beacon', body: 'All hosts up', shareable: true });
    expect(await executeCommand('/beacon:secret', '')).toMatchObject({ ok: true, shareable: false });
  });

  describe('markdown endpoint', () => {
    const note = (extra: Record<string, unknown> = {}) => ({
      name: 'note',
      description: 'Show a note',
      action: { kind: 'markdown', endpoint: '/v1/notes/{arg}', title: 'Note' },
      ...extra,
    });

    it('fetches under /forts/<fort>/api/<service> with the encoded arg', async () => {
      routes[MANIFEST] = manifest([note()]);
      routes['/forts/home/api/beacon/v1/notes/a%20b'] = () => json({ title: 'A B', body: 'hello' });
      await settledList();
      expect(await executeCommand('note', ' a b ')).toEqual({ ok: true, kind: 'markdown', title: 'A B', body: 'hello', shareable: true });
    });

    it('falls back to the manifest title and applies monotonic shareable', async () => {
      routes[MANIFEST] = manifest([note(), note({ name: 'private', shareable: false })]);
      routes['/forts/home/api/beacon/v1/notes/x'] = () => json({ body: 'b', shareable: false });
      routes['/forts/home/api/beacon/v1/notes/y'] = () => json({ body: 'b', shareable: true });
      await settledList();
      expect(await executeCommand('note', 'x')).toEqual({ ok: true, kind: 'markdown', title: 'Note', body: 'b', shareable: false });
      expect(await executeCommand('note', 'y')).toMatchObject({ shareable: true });
      expect(await executeCommand('private', 'y')).toMatchObject({ shareable: false });
    });

    it.each([
      [401, 'forbidden'],
      [403, 'forbidden'],
      [404, 'not_found'],
      [400, 'invalid'],
      [422, 'invalid'],
      [500, 'failed'],
      [503, 'failed'],
    ])('maps HTTP %i to %s', async (status, code) => {
      routes[MANIFEST] = manifest([note()]);
      routes['/forts/home/api/beacon/v1/notes/x'] = () => json({ error: 'e' }, status);
      await settledList();
      expect(await executeCommand('note', 'x')).toMatchObject({ ok: false, code });
    });

    it('fails on oversized, non-JSON or malformed responses', async () => {
      routes[MANIFEST] = manifest([note()]);
      routes['/forts/home/api/beacon/v1/notes/big'] = () => json({ body: 'x'.repeat(32 * 1024) });
      routes['/forts/home/api/beacon/v1/notes/text'] = () => new Response('nope');
      routes['/forts/home/api/beacon/v1/notes/bad'] = () => json({ text: 'x' });
      await settledList();
      for (const arg of ['big', 'text', 'bad']) {
        expect(await executeCommand('note', arg)).toMatchObject({ ok: false, code: 'failed' });
      }
    });

    it('rejects . and .. arguments without fetching', async () => {
      routes[MANIFEST] = manifest([note()]);
      await settledList();
      const before = urls().length;
      expect(await executeCommand('note', '..')).toMatchObject({ ok: false, code: 'invalid' });
      expect(await executeCommand('note', '.')).toMatchObject({ ok: false, code: 'invalid' });
      expect(await executeCommand('note', '../../admin')).toMatchObject({ ok: false, code: 'not_found' });
      // The slash is encoded into the segment, never a traversal.
      expect(urls().slice(before)).toEqual(['/forts/home/api/beacon/v1/notes/..%2F..%2Fadmin']);
    });

    it('short-circuits requires_arg before fetching', async () => {
      routes[MANIFEST] = manifest([note({ requires_arg: true, usage: '/note <id>' })]);
      await settledList();
      const before = urls().length;
      expect(await executeCommand('note', '   ')).toEqual({ ok: false, code: 'invalid', message: 'Usage: /note <id>' });
      expect(urls()).toHaveLength(before);
    });

    it('propagates aborts', async () => {
      routes[MANIFEST] = manifest([note()]);
      await settledList();
      const ctrl = new AbortController();
      routes['/forts/home/api/beacon/v1/notes/x'] = () => {
        ctrl.abort();
        throw new DOMException('aborted', 'AbortError');
      };
      await expect(executeCommand('note', 'x', { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
    });
  });

  describe('navigate', () => {
    const board = (extra: Record<string, unknown> = {}) => ({
      name: 'board',
      description: 'Open a board',
      shareable: true,
      action: { kind: 'navigate', route: '/boards/{arg}', empty_route: '/boards' },
      ...extra,
    });

    it('resolves under /forts/<fort><service.route> and is never shareable', async () => {
      state.services = [beacon({ route: '/beacon-ui' })];
      routes[MANIFEST] = manifest([board()]);
      await settledList();
      expect(await executeCommand('board', 'q 1')).toEqual({ ok: true, kind: 'navigate', route: '/forts/home/beacon-ui/boards/q%201', shareable: false });
      expect(navigate).toHaveBeenLastCalledWith('/forts/home/beacon-ui/boards/q%201');
      expect(await executeCommand('board', '')).toEqual({ ok: true, kind: 'navigate', route: '/forts/home/beacon-ui/boards', shareable: false });
    });

    it('is invalid with empty args and no empty_route, or when requires_arg', async () => {
      routes[MANIFEST] = manifest([
        board({ action: { kind: 'navigate', route: '/boards/{arg}' } }),
        board({ name: 'must', requires_arg: true }),
      ]);
      await settledList();
      expect(await executeCommand('board', '')).toMatchObject({ ok: false, code: 'invalid' });
      expect(await executeCommand('must', '')).toMatchObject({ ok: false, code: 'invalid' });
      expect(navigate).not.toHaveBeenCalled();
    });

    it('rejects . and .. segments from the arg', async () => {
      routes[MANIFEST] = manifest([board()]);
      await settledList();
      expect(await executeCommand('board', '..')).toMatchObject({ ok: false, code: 'invalid' });
      expect(await executeCommand('board', '.')).toMatchObject({ ok: false, code: 'invalid' });
      expect(await executeCommand('board', '%2e%2e')).toMatchObject({ ok: true, route: '/forts/home/beacon/boards/%252e%252e' });
      expect(navigate).toHaveBeenCalledTimes(1);
    });

    it('is only exposed when the service has a UI', async () => {
      state.services = [beacon({ ui: false })];
      routes[MANIFEST] = manifest([board(), status]);
      await settledList();
      expect(await names()).toEqual(expect.arrayContaining(['status']));
      expect(await names()).not.toContain('board');
      expect(await executeCommand('board', 'x')).toMatchObject({ ok: false, code: 'not_found' });
    });

    it('rejects an unsafe service route', async () => {
      state.services = [beacon({ route: '/x/../admin' })];
      routes[MANIFEST] = manifest([board()]);
      await settledList();
      expect(await executeCommand('board', 'x')).toMatchObject({ ok: false, code: 'invalid' });
    });
  });

  describe('completions_endpoint', () => {
    const open = (extra: Record<string, unknown> = {}) => ({
      name: 'open',
      aliases: ['op'],
      description: 'Open a signal',
      usage: '/open <signal>',
      action: { kind: 'navigate', route: '/signals/{arg}' },
      completions_endpoint: '/v1/complete',
      ...extra,
    });
    const ask = (q: string, limit = 15, service = 'beacon', fort = 'home') =>
      `/forts/${fort}/api/${service}/v1/complete?${new URLSearchParams({ q, limit: String(limit) })}`;

    beforeEach(() => {
      routes[MANIFEST] = manifest([status, open()]);
    });

    it('asks the service and passes its suggestions on as plain text', async () => {
      routes[ask('sig & 1')] = () =>
        json({
          items: [
            { id: 'docs#1', label: '<b>One</b>', subtitle: 'docs\nmore', badge: 'Open', tone: 'success', route: '/signals/1?tab=a#x', future: 1 },
            { id: 'docs#2', tone: 'sparkly', label: null },
          ],
        });
      const list = await settledList();
      expect(list.find((c) => c.name === 'open')).toMatchObject({ hasCompletions: true, aliases: ['op'] });
      expect(list.find((c) => c.name === 'status')).toMatchObject({ hasCompletions: false });
      const expected = [
        { id: 'docs#1', label: '<b>One</b>', subtitle: 'docs more', badge: 'Open', tone: 'success', route: '/forts/home/beacon/signals/1?tab=a#x' },
        { id: 'docs#2', label: 'docs#2', tone: 'neutral' },
      ];
      for (const name of ['open', 'op', 'beacon:open', '/beacon:op']) {
        expect(await completeCommand(name, ' sig & 1 ')).toEqual(expected);
      }
    });

    it('skips items it cannot use and ignores those over the limit', async () => {
      const bad = [
        { label: 'No id' },
        { id: 'a\nb' },
        { id: 7 },
        'nope',
        ...['https://evil.example/', '//evil.example', '/../admin', '/%2e%2e/admin', '/a\\b', '/{arg}', 'signals/1'].map((route, i) => ({ id: `r${i}`, route })),
        { id: 'ok', label: 'first' },
        { id: 'ok', label: 'again' },
      ];
      routes[ask('')] = () => json({ items: [...bad, ...Array.from({ length: 20 }, (_, i) => ({ id: `n${i}` }))] });
      await settledList();
      expect(await completeCommand('open', '')).toEqual([
        { id: 'ok', label: 'first' },
        { id: 'n0', label: 'n0' },
        { id: 'n1', label: 'n1' },
      ]);
    });

    it.each([
      ['not JSON', () => new Response('nope')],
      ['a bare list', () => json([{ id: 'x' }])],
      ['not a list of items', () => json({ items: 'x' })],
      ['too large', () => json({ items: [{ id: 'x', label: 'x'.repeat(32 * 1024) }] })],
      ['401', () => json({}, 401)],
      ['403', () => json({}, 403)],
      ['500', () => json({}, 500)],
      ['a network error', () => Promise.reject(new TypeError('network'))],
    ])('suggests and opens nothing when the answer is %s', async (_label, handler) => {
      routes[ask('x')] = handler;
      routes[ask('x', 1)] = handler;
      await settledList();
      expect(await completeCommand('open', 'x')).toEqual([]);
      const code = ['401', '403'].includes(_label) ? 'forbidden' : 'failed';
      expect(await executeCommand('open', 'x')).toMatchObject({ ok: false, code });
      expect(navigate).not.toHaveBeenCalled();
    });

    it('opens the first item when the user selects none', async () => {
      routes[ask('one', 1)] = () => json({ items: [{ id: 'docs#1', route: '/signals/first' }, { id: 'docs#2' }] });
      routes[ask('two', 1)] = () => json({ items: [{ id: 'docs#2' }] });
      await settledList();
      expect(await executeCommand('op', ' one ')).toEqual({ ok: true, kind: 'navigate', route: '/forts/home/beacon/signals/first', shareable: false });
      // Without a route the action runs with the item's id, not with what was typed.
      expect(await executeCommand('beacon:open', 'two')).toMatchObject({ route: '/forts/home/beacon/signals/docs%232' });
      expect(navigate.mock.calls).toEqual([['/forts/home/beacon/signals/first'], ['/forts/home/beacon/signals/docs%232']]);
    });

    it('never guesses a route', async () => {
      routes[ask('none', 1)] = () => json({});
      routes[ask('unsafe', 1)] = () => json({ items: [{ id: 'a', route: '//evil.example' }, { id: 'b', route: '/ok' }] });
      routes[ask('dots', 1)] = () => json({ items: [{ id: '..' }] });
      await settledList();
      expect(await executeCommand('open', 'none')).toEqual({ ok: false, code: 'not_found', message: 'Nothing in Beacon matches "none".' });
      expect(await executeCommand('open', 'unsafe')).toMatchObject({ ok: false, code: 'not_found' });
      expect(await executeCommand('open', 'dots')).toMatchObject({ ok: false, code: 'invalid' });
      expect(await executeCommand('open', '')).toMatchObject({ ok: false, code: 'invalid' });
      expect(navigate).not.toHaveBeenCalled();
    });

    it('sends at most 256 bytes of UTF-8', async () => {
      const fits = 'é'.repeat(128);
      routes[ask(fits)] = () => json({ items: [{ id: 'x' }] });
      await settledList();
      expect(await completeCommand('open', fits)).toHaveLength(1);
      const before = urls().length;
      expect(await completeCommand('open', `${fits}a`)).toEqual([]);
      expect(await executeCommand('open', `${fits}a`)).toMatchObject({ ok: false, code: 'invalid' });
      expect(urls()).toHaveLength(before);
    });

    it('asks again every time, in the fort of the call', async () => {
      routes[ask('x')] = () => json({ items: [{ id: 'home' }] });
      await settledList();
      await completeCommand('open', 'x');
      routes[ask('x')] = () => json({ items: [{ id: 'changed' }] });
      expect(await completeCommand('open', 'x')).toEqual([{ id: 'changed', label: 'changed' }]);

      routes['/forts/other/api/services'] = () =>
        json({ services: [{ name: 'beacon', label: 'Beacon', route: '/beacon', ui: true, connected: true, commands_path: '/v1/commands' }] });
      routes['/forts/other/api/beacon/v1/commands'] = manifest([open()]);
      routes[ask('x', 15, 'beacon', 'other')] = () => json({ items: [{ id: 'other', route: '/o' }] });
      expect(await completeCommand('open', 'x', { fort: 'other' })).toEqual([{ id: 'other', label: 'other', route: '/forts/other/beacon/o' }]);
    });

    it('cancels the request when the caller aborts', async () => {
      await settledList();
      for (const run of [completeCommand, executeCommand]) {
        const ctrl = new AbortController();
        let sent: AbortSignal | null | undefined;
        const hang: Handler = (_url, init) =>
          new Promise((_resolve, reject) => {
            sent = init.signal;
            init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
            ctrl.abort();
          });
        routes[ask('x')] = hang;
        routes[ask('x', 1)] = hang;
        await expect(run('open', 'x', { signal: ctrl.signal })).rejects.toMatchObject({ name: 'AbortError' });
        expect(sent?.aborted).toBe(true);
      }
      expect(state.listeners.size).toBe(0);
    });

    it.each([
      ['the fort changes', () => { state.fort = 'other'; }],
      ['the service disconnects', () => { state.services = [beacon({ connected: false })]; }],
      ['the service is updated', () => { state.services = [beacon({ ui_hash: 'h2' })]; }],
    ])('drops an answer that arrives after %s', async (_label, change) => {
      await settledList();
      const late: Handler = () => {
        change();
        for (const l of [...state.listeners]) l();
        return json({ items: [{ id: 'late', route: '/late' }] });
      };
      routes[ask('x')] = late;
      routes[ask('x', 1)] = late;
      expect(await completeCommand('open', 'x', { fort: 'home' })).toEqual([]);
      state.fort = 'home';
      state.services = [beacon()];
      clearCommandCaches();
      expect(await executeCommand('open', 'x')).toMatchObject({ ok: false, code: 'unavailable' });
      expect(navigate).not.toHaveBeenCalled();
    });

    it('keeps the answer when an unrelated service changes', async () => {
      await settledList();
      routes[ask('x')] = () => {
        state.services = [beacon(), svc('new')];
        for (const l of [...state.listeners]) l();
        return json({ items: [{ id: 'x' }] });
      };
      expect(await completeCommand('open', 'x')).toHaveLength(1);
    });

    it.each(['', 'v1/complete', '//evil.example/x', '/v1/../x', '/v1/%2e%2e/x', '/v1/x?y=1', '/v1/x#y', '/v1/{arg}', 'https://evil.example/', 7])(
      'skips only the command whose completions_endpoint is %j',
      async (completions_endpoint) => {
        routes[MANIFEST] = manifest([status, open({ completions_endpoint })]);
        await settledList();
        expect(await names()).toContain('status');
        expect(await names()).not.toContain('open');
      },
    );

    it('leaves commands without the field as they were', async () => {
      routes[MANIFEST] = manifest([open({ completions_endpoint: undefined })]);
      const list = await settledList();
      expect(list.find((c) => c.name === 'open')).toMatchObject({ hasCompletions: false });
      const before = urls().length;
      expect(await completeCommand('open', 'x')).toEqual([]);
      expect(await executeCommand('open', 'x')).toMatchObject({ route: '/forts/home/beacon/signals/x' });
      expect(urls()).toHaveLength(before);
    });

    it('asks the right service when two declare the same name', async () => {
      state.services = [beacon(), svc('relay', { label: 'Relay', commands_path: '/v1/commands' })];
      routes['/forts/home/api/relay/v1/commands'] = manifest([open()]);
      routes[ask('x', 1, 'relay')] = () => json({ items: [{ id: 'r', route: '/r' }] });
      await settledList();
      expect(await executeCommand('open', 'x')).toMatchObject({ ok: false, code: 'invalid' });
      expect(await completeCommand('open', 'x')).toEqual([]);
      expect(await executeCommand('relay:open', 'x')).toMatchObject({ route: '/forts/home/relay/r' });
    });

    it('completes a markdown command, which still runs its own action', async () => {
      state.services = [beacon({ ui: false })];
      routes[MANIFEST] = manifest([{ ...status, completions_endpoint: '/v1/complete' }]);
      // Without a UI there is nowhere to go, but the value still completes.
      routes[ask('h')] = () => json({ items: [{ id: 'host1', route: '/hosts/1' }] });
      await settledList();
      expect(await completeCommand('status', 'h')).toEqual([{ id: 'host1', label: 'host1' }]);
      expect(await executeCommand('status', 'h')).toMatchObject({ ok: true, body: 'All hosts up' });
    });
  });

  describe('summary', () => {
    const meter = { label: 'Weekly', percent: 42.5, target_percent: 60, detail: '17 of 40', tone: 'success', resets_at: '2027-01-04T00:00:00Z' };
    const group = { title: 'Team', subtitle: 'Shared', stale: true, meters: [meter, { label: 'Daily', percent: 0, tone: 'sparkly' }, { label: 'Unknown' }] };
    const summary = { groups: [group, { title: 'Empty' }], observed_at: '2026-12-29T02:00:00Z', route: '/usage' };
    const answer = (value: unknown, extra: object = {}) => {
      routes['/forts/home/api/beacon/v1/usage'] = () => json({ title: 'Usage', body: '**42.5%**', summary: value, ...extra });
      return executeCommand('usage', '');
    };
    const bodyOnly = { ok: true, kind: 'markdown', title: 'Usage', body: '**42.5%**', shareable: true };

    beforeEach(async () => {
      routes[MANIFEST] = manifest([{ name: 'usage', description: 'Show usage', action: { kind: 'markdown', endpoint: '/v1/usage' } }]);
      await settledList();
    });

    it('passes a valid summary on next to the body', async () => {
      expect(await answer(summary, { shareable: false })).toEqual({
        ...bodyOnly,
        shareable: false,
        summary: {
          observedAt: '2026-12-29T02:00:00.000Z',
          route: '/forts/home/beacon/usage',
          groups: [
            {
              title: 'Team',
              subtitle: 'Shared',
              stale: true,
              meters: [
                { label: 'Weekly', percent: 42.5, targetPercent: 60, detail: '17 of 40', tone: 'success', resetsAt: '2027-01-04T00:00:00.000Z' },
                { label: 'Daily', percent: 0, tone: 'neutral' },
                { label: 'Unknown', tone: 'neutral' },
              ],
            },
            { title: 'Empty', stale: false, meters: [] },
          ],
        },
      });
    });

    it.each<[string, unknown]>([
      ['missing', undefined],
      ['null', null],
      ['not an object', 'x'],
      ['without groups', { ...summary, groups: [] }],
      ['with a percentage over 100', { groups: [{ meters: [{ percent: 100.1 }] }] }],
      ['with a negative percentage', { groups: [{ meters: [{ percent: -1 }] }] }],
      ['with NaN', { groups: [{ meters: [{ percent: 'NaN' }] }] }],
      ['with an infinite target', { groups: [{ meters: [{ target_percent: 'Infinity' }] }] }],
      ['with text for a number', { groups: [{ meters: [{ percent: 'lots' }] }] }],
      ['with one bad group', { groups: [group, { title: 7 }] }],
      ['with control characters', { groups: [{ title: 'a\u0000b' }] }],
      ['with a bad time', { ...summary, observed_at: 'yesterday' }],
      ['with a route elsewhere', { ...summary, route: 'https://evil.example/' }],
      ['with a traversal', { ...summary, route: '/../admin' }],
    ])('shows only the body when the summary is %s', async (_label, value) => {
      expect(await answer(value)).toEqual(bodyOnly);
    });

    it('still needs a body, and counts the summary in the size limit', async () => {
      expect(await answer(summary, { body: undefined })).toMatchObject({ ok: false, code: 'failed' });
      expect(await answer({ groups: [{ title: 'x'.repeat(32 * 1024) }] })).toMatchObject({ ok: false, code: 'failed' });
    });

    it('leaves the route out when the service has no UI', async () => {
      state.services = [beacon({ ui: false })];
      const result = await answer(summary);
      expect(result).toMatchObject({ ok: true, summary: { groups: [{ title: 'Team' }, { title: 'Empty' }] } });
      expect(result).not.toHaveProperty('summary.route');
    });
  });

  describe('collisions', () => {
    it('accepts the canonical /<service>:<name> and aliases', async () => {
      routes[MANIFEST] = manifest([{ ...status, aliases: ['st'] }]);
      await settledList();
      for (const name of ['status', '/beacon:status', 'BEACON:STATUS', 'st', 'beacon:st']) {
        expect(await executeCommand(name, '')).toMatchObject({ ok: true, kind: 'markdown' });
      }
    });

    it('never shadows core commands', async () => {
      routes[MANIFEST] = manifest([
        { ...status, name: 'help', description: 'Beacon help' },
        { ...status, name: 'armory', description: 'Beacon armory', aliases: ['help'] },
      ]);
      await settledList();
      const list = await listCommands();
      expect(list.filter((c) => c.name === 'help')).toHaveLength(1);
      expect(list.find((c) => c.name === 'help')?.service).toBe('scope');
      expect(list.map((c) => c.name)).toEqual(expect.arrayContaining(['beacon:help', 'beacon:armory']));
      expect(list.find((c) => c.name === 'beacon:armory')?.aliases).toBeUndefined();
      expect(await executeCommand('help', '')).toMatchObject({ title: 'WorkFort commands' });
      expect(await executeCommand('beacon:help', '')).toMatchObject({ body: 'All hosts up' });
    });

    it('prefixes every service on a bare-name collision, regardless of order', async () => {
      const relay = (opts: Partial<Svc> = {}) => svc('relay', { commands_path: '/v1/commands', ...opts });
      routes['/forts/home/api/relay/v1/commands'] = manifest([{ ...status, description: 'Relay status', usage: '/status' }]);

      state.services = [beacon(), relay()];
      await settledList();
      const a = (await listCommands()).filter((c) => c.description.endsWith('status')).map((c) => c.name).sort();

      clearCommandCaches();
      state.services = [relay(), beacon()];
      await settledList();
      const b = (await listCommands()).filter((c) => c.description.endsWith('status')).map((c) => c.name).sort();

      expect(a).toEqual(['beacon:status', 'relay:status']);
      expect(b).toEqual(a);
      const relayDesc = (await listCommands()).find((c) => c.name === 'relay:status');
      expect(relayDesc?.usage).toBe('/relay:status');
      expect((await listCommands()).find((c) => c.name === 'beacon:status')?.usage).toBe('/beacon:status [host]');
      expect(await executeCommand('status', '')).toMatchObject({ ok: false, code: 'invalid', message: expect.stringContaining('/beacon:status or /relay:status') });
      expect(await executeCommand('relay:status', '')).toMatchObject({ ok: true });
    });

    it('prefixes built-ins too when a service claims their name', async () => {
      state.services = [beacon(), svc('flow')];
      routes[MANIFEST] = manifest([{ ...status, name: 'workitem', description: 'Beacon workitem' }]);
      await settledList();
      const listed = await names();
      expect(listed).toEqual(expect.arrayContaining(['flow:workitem', 'beacon:workitem']));
      expect(listed).not.toContain('workitem');
      // The built-in keeps its unique alias and completions.
      expect((await listCommands()).find((c) => c.name === 'flow:workitem')).toMatchObject({ aliases: ['wi'], usage: '/flow:workitem <id or query>' });
      routes['/forts/home/api/flow/v1/items?q=&limit=15'] = () => json({ items: [{ id: 'wi_1', title: 'One' }] });
      expect(await completeCommand('flow:workitem', '')).toHaveLength(1);
    });

    it('drops colliding aliases silently', async () => {
      const relay = svc('relay', { commands_path: '/v1/commands' });
      state.services = [beacon(), relay, svc('flow')];
      routes[MANIFEST] = manifest([{ ...status, aliases: ['s', 'wi', 'help', 'ping'] }]);
      routes['/forts/home/api/relay/v1/commands'] = manifest([
        { ...status, name: 'relay-status', aliases: ['s'] },
        { ...status, name: 'ping' },
      ]);
      await settledList();
      const list = await listCommands();
      expect(list.find((c) => c.name === 'status')?.aliases).toBeUndefined();
      expect(list.find((c) => c.name === 'relay-status')?.aliases).toBeUndefined();
      // Both claimants of `wi` lose it, built-in or not.
      expect(list.find((c) => c.name === 'workitem')?.aliases).toBeUndefined();
      expect(await executeCommand('wi', 'x')).toMatchObject({ ok: false, code: 'not_found' });
      expect(list.find((c) => c.name === 'ping')?.service).toBe('relay');
      expect(await executeCommand('s', '')).toMatchObject({ ok: false, code: 'not_found' });
      expect(await executeCommand('beacon:s', '')).toMatchObject({ ok: true });
    });

    it('de-duplicates a built-in its own service also declares', async () => {
      state.services = [svc('flow', { label: 'Flow', commands_path: '/v1/commands' })];
      routes['/forts/home/api/flow/v1/commands'] = manifest([{ ...status, name: 'workitem', description: 'Declared workitem' }]);
      await settledList();
      const list = await listCommands();
      const items = list.filter((c) => c.name.endsWith('workitem'));
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ name: 'workitem', description: 'Jump to a Flow work item', serviceLabel: 'Flow', hasCompletions: true });
    });
  });

  it('lists declared commands in /help', async () => {
    await settledList();
    const res = (await executeCommand('help', '')) as { body: string; shareable?: boolean };
    expect(res.body).toContain('`/status [host]` — Show Beacon status');
    expect(res.shareable).toBe(true);
  });
});

describe('result shareability', () => {
  it('marks quotas shareable and armory not', async () => {
    routes['/forts/home/api/supply-depot/v1/pools'] = () => json(POOLS);
    expect(await executeCommand('quotas', '')).toMatchObject({ shareable: true });
    state.services = [];
    routes[DEFAULT_CATALOG_URL] = () => json(catalogOf([]));
    expect(await executeCommand('armory', '')).toMatchObject({ kind: 'armory', shareable: false });
  });

  it('exposes catalog commands on /armory apps', async () => {
    state.services = [];
    const app = { ...exampleApp(), commands: [{ name: 'ping', description: 'Ping a host', usage: '/ping <host>' }] };
    routes[DEFAULT_CATALOG_URL] = () => json(catalogOf([app, { ...exampleApp(), id: 'plain', name: 'plain' }]));
    const res = (await executeCommand('armory', '')) as Extract<Awaited<ReturnType<typeof executeCommand>>, { kind: 'armory' }>;
    expect(res.apps[0].commands).toEqual([{ name: 'ping', description: 'Ping a host', usage: '/ping <host>' }]);
    expect('commands' in res.apps[1]).toBe(false);
  });
});
