import { create, type MessageInitShape } from '@bufbuild/protobuf';
import { EntityRefSchema, fromWireJson, ResolveRefsRequestSchema, ResolveRefsResponseSchema, toWireJson } from '@workfort/proto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  fort: 'home',
  services: [] as Array<{
    name: string; connected: boolean; enabled: boolean; ui?: boolean; project_id?: string; entity_prefixes?: string[];
  }>,
}));

vi.mock('../stores/services', () => ({
  fortName: () => state.fort,
  services: () => state.services,
}));

import { entityRoute, installEntityBridge, navigateEntity, resolveEntities } from './entities';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

/** What the made-up services of these tests declare. */
const DECLARED: Record<string, string[]> = { tasks: ['ta_', 'st_', 'tr_', 'bd_'], notes: ['nt_', 'iss_'] };
const svc = (name: string, connected = true) => ({ name, connected, enabled: true, ui: true, entity_prefixes: DECLARED[name] });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** A `workfort.common.v1.ResolveRefsResponse` answer. */
const refsAnswer = (refs: Record<string, MessageInitShape<typeof EntityRefSchema>>): Response =>
  json(toWireJson(ResolveRefsResponseSchema, create(ResolveRefsResponseSchema, { refs })));

/** Echo handler: returns a ref for every requested ID. */
function echo(service: string): Handler {
  return (_url, init) => {
    const { ids } = fromWireJson(ResolveRefsRequestSchema, JSON.parse(String(init.body)));
    const refs: Record<string, MessageInitShape<typeof EntityRefSchema>> = {};
    for (const id of ids) refs[id] = { id, kind: service, title: `T ${id}`, url: `/${service}/x/${id}` };
    return refsAnswer(refs);
  };
}

let fetchMock: ReturnType<typeof vi.fn>;
let routes: Record<string, Handler>;

beforeEach(() => {
  state.fort = 'home';
  state.services = [svc('tasks'), svc('notes')];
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

const calls = () => fetchMock.mock.calls.map(([url, init]) => [url, init && JSON.parse(String(init.body ?? 'null'))]);

describe('installEntityBridge', () => {
  it('publishes window.__WORKFORT_ENTITIES__', () => {
    installEntityBridge();
    const bridge = window.__WORKFORT_ENTITIES__!;
    expect(bridge.prefixes).toEqual(['ta_', 'st_', 'tr_', 'bd_', 'nt_', 'iss_']);
    expect(Object.isFrozen(bridge.prefixes)).toBe(true);
    expect(typeof bridge.resolve).toBe('function');
    expect(typeof bridge.navigate).toBe('function');
  });
});

describe('resolveEntities', () => {
  it('resolves iss_ model issues via Notes alongside nt_ IDs', async () => {
    const id = 'iss_0123456789abcdef';
    const missing = 'iss_fedcba9876543210';
    routes['/forts/home/api/notes/v1/refs'] = () =>
      refsAnswer({
        nt_1: { kind: 'doc', title: 'Doc', url: '/notes/docs/nt_1' },
        [id]: { kind: 'model_issue', title: 'claude-x', subtitle: 'acct · 2 agents, 1 team', url: `/notes/model-issues/${id}` },
      });
    routes['/forts/home/api/tasks/v1/refs'] = echo('tasks');
    const out = await resolveEntities(['ta_1', 'nt_1', id, missing]);
    expect(calls()).toEqual(
      expect.arrayContaining([['/forts/home/api/notes/v1/refs', { ids: ['nt_1', id, missing] }]]),
    );
    expect(calls().filter(([u]) => u === '/forts/home/api/notes/v1/refs')).toHaveLength(1);
    expect(out[id].route).toBe(`/forts/home/notes/model-issues/${id}`);
    expect(out[id].title).toBe('claude-x');
    expect(out[id].subtitle).toBe('acct · 2 agents, 1 team');
    expect(out[missing]).toBeUndefined();
  });

  it('batches by owning service, dedupes and ignores unknown IDs', async () => {
    routes['/forts/home/api/tasks/v1/refs'] = echo('tasks');
    routes['/forts/home/api/notes/v1/refs'] = echo('notes');
    const out = await resolveEntities([
      'ta_1', 'st_2', 'tr_3', 'nt_4', 'ta_1', 'zz_5', 'ta_', '', 42 as unknown as string,
    ]);
    expect(Object.keys(out).sort()).toEqual(['nt_4', 'st_2', 'ta_1', 'tr_3']);
    expect(out.ta_1).toEqual({ id: 'ta_1', kind: 'tasks', title: 'T ta_1', route: '/forts/home/tasks/x/ta_1' });
    expect(out.nt_4.route).toBe('/forts/home/notes/x/nt_4');
    expect(calls()).toEqual(
      expect.arrayContaining([
        ['/forts/home/api/tasks/v1/refs', { ids: ['ta_1', 'st_2', 'tr_3'] }],
        ['/forts/home/api/notes/v1/refs', { ids: ['nt_4'] }],
      ]),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('resolves Tasks instances in the Tasks batch and keeps the board query', async () => {
    const id = 'bd_f21c5e96';
    const url = `/tasks/work-items?view=board&instance_id=${id}`;
    routes['/forts/home/api/tasks/v1/refs'] = () =>
      refsAnswer({
        ta_1: { kind: 'work_item', title: 'One', url: '/tasks/work-items/ta_1' },
        [id]: { kind: 'instance', title: 'scope-sdlc', url },
        bd_2: { kind: 'instance', title: 'other', url: '/tasks/work-items?view=board&instance_id=bd_2&project_id=prj_1' },
      });
    const out = await resolveEntities(['ta_1', id, 'bd_2', 'bd_']);
    expect(calls()).toEqual([['/forts/home/api/tasks/v1/refs', { ids: ['ta_1', id, 'bd_2'] }]]);
    expect(out[id]).toEqual({ id, kind: 'instance', title: 'scope-sdlc', route: `/forts/home${url}` });
    expect(out.bd_2.route).toBe(
      '/forts/home/tasks/work-items?view=board&instance_id=bd_2&project_id=prj_1',
    );

    const seen: unknown[] = [];
    const listener = (ev: Event) => seen.push((ev as CustomEvent).detail);
    window.addEventListener('workfort:open-route', listener);
    navigateEntity(out[id].route);
    window.removeEventListener('workfort:open-route', listener);
    expect(seen).toEqual([`/forts/home${url}`]);
  });

  it('makes no request when no ID has a known prefix', async () => {
    expect(await resolveEntities(['x_1', 'ta_', 'nt_'])).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('chunks more than 100 IDs per service', async () => {
    routes['/forts/home/api/tasks/v1/refs'] = echo('tasks');
    const ids = Array.from({ length: 205 }, (_, i) => `ta_${i}`);
    const out = await resolveEntities(ids);
    expect(Object.keys(out)).toHaveLength(205);
    expect(calls().map(([, body]) => body.ids.length)).toEqual([100, 100, 5]);
  });

  it('skips missing and disconnected services without fetching', async () => {
    state.services = [svc('tasks'), svc('notes', false)];
    routes['/forts/home/api/tasks/v1/refs'] = echo('tasks');
    const out = await resolveEntities(['ta_1', 'nt_1']);
    expect(Object.keys(out)).toEqual(['ta_1']);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    state.services = [svc('notes')];
    fetchMock.mockClear();
    expect(await resolveEntities(['ta_1'])).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('isolates per-service failures', async () => {
    routes['/forts/home/api/tasks/v1/refs'] = echo('tasks');
    for (const status of [500, 404, 403, 401]) {
      routes['/forts/home/api/notes/v1/refs'] = () => json({ error: 'x' }, status);
      const out = await resolveEntities(['ta_1', 'nt_1']);
      expect(Object.keys(out)).toEqual(['ta_1']);
    }
    routes['/forts/home/api/notes/v1/refs'] = () => new Response('not json', { status: 200 });
    expect(Object.keys(await resolveEntities(['ta_1', 'nt_1']))).toEqual(['ta_1']);
    routes['/forts/home/api/notes/v1/refs'] = () => Promise.reject(new TypeError('network'));
    expect(Object.keys(await resolveEntities(['ta_1', 'nt_1']))).toEqual(['ta_1']);
  });

  it('omits IDs the service leaves out (e.g. forbidden) and keeps optional fields', async () => {
    routes['/forts/home/api/tasks/v1/refs'] = () =>
      refsAnswer({
        ta_1: { kind: 'work_item', title: 'One', url: '/tasks/work-items/ta_1?project_id=prj_1', status: 'open', subtitle: 'Sub', tone: 'info' },
        ta_9: { kind: 'work_item', title: 'Not asked', url: '/tasks/x' },
      });
    const out = await resolveEntities(['ta_1', 'ta_2']);
    expect(out).toEqual({
      ta_1: {
        id: 'ta_1',
        kind: 'work_item',
        title: 'One',
        route: '/forts/home/tasks/work-items/ta_1?project_id=prj_1',
        status: 'open',
        subtitle: 'Sub',
        tone: 'info',
      },
    });
  });

  it('reads empty, null and missing fields the same, and skips only malformed entries', async () => {
    // Raw JSON: Notes sends "" where Tasks leaves the field out, and unknown fields are ignored.
    routes['/forts/home/api/tasks/v1/refs'] = () =>
      json({
        refs: {
          ta_1: { id: 'ta_1', kind: 'work_item', title: 'One', url: '/tasks/a', status: '', subtitle: null, future: 1 },
          ta_2: { kind: 'work_item', title: 7, url: '/tasks/b' },
          ta_3: { kind: 'work_item', title: '', url: '/tasks/c' },
          ta_4: { title: 'No kind', url: '/tasks/d' },
          ta_5: 'nope',
          ta_6: null,
        },
      });
    expect(await resolveEntities(['ta_1', 'ta_2', 'ta_3', 'ta_4', 'ta_5', 'ta_6'])).toEqual({
      ta_1: { id: 'ta_1', kind: 'work_item', title: 'One', route: '/forts/home/tasks/a' },
    });
  });

  it('drops refs with unsafe URLs', async () => {
    routes['/forts/home/api/tasks/v1/refs'] = () =>
      refsAnswer({
        ta_1: { kind: 'k', title: 't', url: 'https://evil.com/x' },
        ta_2: { kind: 'k', title: 't', url: 'javascript:alert(1)' },
        ta_3: { kind: 'k', title: 't', url: '//evil.com' },
        ta_4: { kind: 'k', title: 't', url: '/forts/home/tasks/a' },
      });
    const out = await resolveEntities(['ta_1', 'ta_2', 'ta_3', 'ta_4']);
    expect(out).toEqual({ ta_4: { id: 'ta_4', kind: 'k', title: 't', route: '/forts/home/tasks/a' } });
  });

  it('propagates an abort', async () => {
    routes['/forts/home/api/tasks/v1/refs'] = echo('tasks');
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(resolveEntities(['ta_1'], { signal: ctrl.signal })).rejects.toBeDefined();

    const late = new AbortController();
    routes['/forts/home/api/tasks/v1/refs'] = () => {
      late.abort();
      throw new DOMException('aborted', 'AbortError');
    };
    await expect(resolveEntities(['ta_1'], { signal: late.signal })).rejects.toBeDefined();
  });

  it('resolves in an explicit other fort through its service list', async () => {
    state.services = [];
    routes['/forts/other/api/services'] = () =>
      json({ fort: 'other', services: [{ name: 'tasks', connected: true, ui: true, entity_prefixes: ['ta_'] }] });
    routes['/forts/other/api/tasks/v1/refs'] = echo('tasks');
    const out = await resolveEntities(['ta_1'], { fort: ' other ' });
    expect(out.ta_1.route).toBe('/forts/other/tasks/x/ta_1');
  });

  it('fails closed when the other fort service list errors', async () => {
    const out = await resolveEntities(['ta_1'], { fort: 'gone' });
    expect(out).toEqual({});
  });

  it('returns nothing without a fort', async () => {
    state.fort = '';
    expect(await resolveEntities(['ta_1'])).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('declared entity prefixes', () => {
  const declares = (name: string, entity_prefixes: string[], extra: object = {}) => ({ ...svc(name), entity_prefixes, ...extra });
  const prefixes = () => {
    installEntityBridge();
    return window.__WORKFORT_ENTITIES__!.prefixes;
  };
  const refs = (name: string) => `/forts/home/api/${name}/v1/refs`;

  beforeEach(() => {
    for (const name of ['beacon', 'relay', 'tasks', 'notes']) routes[refs(name)] = echo(name);
  });

  it('asks the service that declares a prefix', async () => {
    state.services = [svc('tasks'), declares('beacon', ['zz_', 'y2_'])];
    const out = await resolveEntities(['zz_1', 'y2_a_b', 'ta_1', 'qq_1', 'zz_']);
    expect(Object.fromEntries(Object.entries(out).map(([id, e]) => [id, e.kind]))).toEqual({ zz_1: 'beacon', y2_a_b: 'beacon', ta_1: 'tasks' });
    expect(prefixes()).toEqual(['ta_', 'st_', 'tr_', 'bd_', 'zz_', 'y2_']);
    expect(prefixes()).toBe(prefixes());
  });

  it('knows no prefix that nobody declares, whatever the services are called', async () => {
    // Names and prefixes Scope once had built in.
    state.services = [declares('flow', []), declares('hive', [])];
    expect(prefixes()).toEqual([]);
    expect(await resolveEntities(['wi_1', 'stp_1', 'trn_1', 'ins_1', 'doc_1', 'mi_1'])).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['both connected', {}],
    ['one disconnected', { connected: false }],
    ['one disconnected and without a UI', { connected: false, enabled: false, ui: false }],
  ])('asks nobody about a prefix two services claim (%s)', async (_label, extra) => {
    for (const services of [
      [declares('beacon', ['zz_', 'y2_']), declares('relay', ['zz_'], extra)],
      [declares('relay', ['zz_'], extra), declares('beacon', ['zz_', 'y2_'])],
    ]) {
      state.services = services;
      expect(Object.keys(await resolveEntities(['zz_1', 'y2_1']))).toEqual(['y2_1']);
      expect(prefixes()).not.toContain('zz_');
      expect(prefixes()).toContain('y2_');
    }
  });

  it('stays closed when three services claim a prefix', async () => {
    state.services = ['beacon', 'relay', 'third'].map((name) => declares(name, ['zz_']));
    expect(await resolveEntities(['zz_1'])).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ignores what project-hosted services claim, also as a collision', async () => {
    const hosted = declares('hosted', ['zz_', 'hh_'], { project_id: 'prj_1' });
    state.services = [hosted, declares('beacon', ['zz_']), { ...svc('tasks'), project_id: 'prj_1' }];
    expect(Object.keys(await resolveEntities(['zz_1', 'hh_1', 'ta_1']))).toEqual(['zz_1']);
    expect(prefixes()).not.toContain('hh_');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ignores malformed prefixes', async () => {
    state.services = [declares('beacon', ['ZZ_', 'zz', 'a_b_', '_', ''])];
    expect(await resolveEntities(['ZZ_1', 'zz1', 'a_b_1', '_1'])).toEqual({});
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('follows discovery changes and the active fort', async () => {
    state.services = [declares('beacon', ['zz_'])];
    expect((await resolveEntities(['zz_1'])).zz_1.kind).toBe('beacon');
    state.services = [declares('relay', ['zz_'])];
    expect((await resolveEntities(['zz_1'])).zz_1.kind).toBe('relay');
    state.services = [];
    expect(await resolveEntities(['zz_1'])).toEqual({});
    expect(prefixes()).not.toContain('zz_');
  });

  it('drops answers when the owner or the fort changed meanwhile', async () => {
    const before = [svc('tasks'), declares('beacon', ['zz_'])];
    const during = (change: () => void) => {
      state.fort = 'home';
      state.services = before;
      routes[refs('beacon')] = (url, init) => {
        change();
        return echo('beacon')(url, init);
      };
      return resolveEntities(['zz_1', 'ta_1']);
    };
    expect(Object.keys(await during(() => { state.services = [...before, declares('relay', ['zz_'])]; }))).toEqual(['ta_1']);
    expect(await during(() => { state.fort = 'other'; })).toEqual({});
  });
});

describe('entityRoute', () => {
  it('prefixes the fort without doubling it', () => {
    expect(entityRoute('/flow/a', 'home')).toBe('/forts/home/flow/a');
    expect(entityRoute('/forts/home/flow/a', 'home')).toBe('/forts/home/flow/a');
    expect(entityRoute('/forts/my%20fort/flow/a', 'my fort')).toBe('/forts/my%20fort/flow/a');
    expect(entityRoute('/flow/a', 'my fort')).toBe('/forts/my%20fort/flow/a');
    expect(entityRoute('https://x', 'home')).toBeNull();
    expect(entityRoute('//x', 'home')).toBeNull();
    expect(entityRoute(undefined, 'home')).toBeNull();
  });
});

describe('navigateEntity', () => {
  it('dispatches workfort:open-route for relative routes only', () => {
    const seen: unknown[] = [];
    const listener = (ev: Event) => seen.push((ev as CustomEvent).detail);
    window.addEventListener('workfort:open-route', listener);
    navigateEntity('/forts/home/flow/work-items/wi_1?project_id=prj_1');
    navigateEntity('https://evil.com');
    navigateEntity('//evil.com');
    navigateEntity('javascript:alert(1)');
    navigateEntity(42 as unknown as string);
    window.removeEventListener('workfort:open-route', listener);
    expect(seen).toEqual(['/forts/home/flow/work-items/wi_1?project_id=prj_1']);
  });
});
