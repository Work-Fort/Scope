import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Svc = { name: string; connected: boolean; enabled: boolean; ui: boolean; route?: string };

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

import {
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
  at: '2026-12-18T12:00:00Z',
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
          startedAt: '2026-12-18T10:00:00Z',
          resetsAt: '2026-12-18T15:00:00Z',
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
  state.services = [svc('allot', { ui: false }), svc('flow')];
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
  it('lists help, quotas (allot without UI) and workitem (flow with UI)', async () => {
    const list = await listCommands();
    expect(list.map((c) => c.name)).toEqual(['help', 'quotas', 'workitem']);
    expect(list[1]).toEqual({
      name: 'quotas',
      description: 'Show subscription pool quotas and pacing',
      usage: '/quotas [--share]',
      service: 'allot',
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
    state.services = [svc('allot', { connected: false }), svc('flow', { enabled: false })];
    expect(await names()).toEqual(['help']);
  });

  it('requires flow to have a UI', async () => {
    state.services = [svc('allot', { ui: false }), svc('flow', { ui: false })];
    expect(await names()).toEqual(['help', 'quotas']);
  });

  it('returns copies callers cannot use to mutate the registry', async () => {
    const [, , wi] = await listCommands();
    wi.aliases!.push('x');
    wi.name = 'mutated';
    expect((await listCommands())[2]).toMatchObject({ name: 'workitem', aliases: ['wi'] });
  });

  it('fetches the services of another fort', async () => {
    routes['/forts/other/api/services'] = () =>
      json({ fort: 'other', services: [{ name: 'allot', label: 'Allot', route: '/allot', ui: false, connected: true }] });
    expect(await names({ fort: 'other' })).toEqual(['help', 'quotas']);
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
  const URL = '/forts/home/api/allot/v1/pools';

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

  it('includes the route only when allot has a UI', async () => {
    state.services = [svc('allot', { ui: true, route: '/allot' })];
    routes[URL] = () => json(POOLS);
    const res = (await executeCommand('quotas', '')) as { route?: string };
    expect(res.route).toBe('/forts/home/allot');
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

  it('is unavailable when allot is disconnected', async () => {
    state.services = [svc('allot', { connected: false })];
    expect(await executeCommand('quotas', '')).toMatchObject({ ok: false, code: 'unavailable' });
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
      json({ fort: 'ox', services: [{ name: 'allot', label: 'Allot', route: '/allot', ui: false, connected: true }] });
    routes['/forts/ox/api/allot/v1/pools'] = () => json(POOLS);
    expect(await executeCommand('quotas', '', { fort: ' ox ' })).toMatchObject({ ok: true, kind: 'quotas' });
  });
});

describe('quotasMarkdown', () => {
  it('handles garbage input', () => {
    expect(quotasMarkdown(null)).toContain('No subscription pools');
    expect(quotasMarkdown({ pools: [null, { windows: [null] }] })).toContain('pool');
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
    expect(res).toEqual({ ok: true, kind: 'navigate', route: '/forts/home/flow/work-items/wi_abc?project_id=p1' });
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
    expect(res).toEqual({ ok: true, kind: 'navigate', route: '/forts/home/flow/work-items/wi_zzz?project_id=p2' });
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
    expect(res).toEqual({ ok: true, kind: 'navigate', route: '/forts/home/flow/work-items/wi_q' });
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
