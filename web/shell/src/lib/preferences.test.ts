import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from './saved-settings.fixture';
import {
  applyMergePatch,
  clearPreferencesSession,
  getPreference,
  installPreferencesBridge,
  patchPreference,
  registerPreferenceSources,
  resetPreference,
  resetPreferencesForTests,
  revalidatePreferences,
  subscribePreference,
  PREFERENCES_DEBOUNCE_MS,
  PREFERENCES_REVALIDATE_MS,
} from './preferences';

type Svc = { name: string; connected: boolean; enabled: boolean };
type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
type Handler = (call: Call) => Response | Promise<Response>;

const state = {
  fort: 'home',
  services: [] as Svc[],
  authenticated: true,
  listeners: new Set<() => void>(),
};

const hive = (connected = true): Svc => ({ name: 'hive', connected, enabled: true });
const LIST = '/forts/home/api/hive/v1/me/preferences';
const NS = `${LIST}/sharkfin`;

function json(body: unknown, status = 200, etag?: string): Response {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (etag) headers.ETag = etag;
  return new Response(JSON.stringify(body), { status, headers });
}

const doc = (value: Record<string, unknown>, revision: number) =>
  json({ namespace: 'sharkfin', value, revision, updated_at: '2026-12-19T00:00:00Z' }, 200, `"${revision}"`);

let calls: Call[];
let routes: Record<string, Handler>;

function route(method: string, url: string, handler: Handler): void {
  routes[`${method} ${url}`] = handler;
}

function headersOf(init?: RequestInit): Record<string, string> {
  const out: Record<string, string> = {};
  new Headers(init?.headers).forEach((v, k) => (out[k] = v));
  return out;
}

function changed(): void {
  for (const cb of [...state.listeners]) cb();
}

function register(): void {
  registerPreferenceSources({
    fort: () => state.fort,
    services: () => state.services,
    authenticated: () => state.authenticated,
    subscribe: (cb) => {
      state.listeners.add(cb);
      return () => state.listeners.delete(cb);
    },
  });
}

/** Lets queued promises and fetch handlers run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
  savedSettings.clear();
  resetPreferencesForTests();
  state.fort = 'home';
  state.services = [];
  state.authenticated = true;
  state.listeners.clear();
  calls = [];
  routes = {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const call: Call = {
        url,
        method: (init.method ?? 'GET').toUpperCase(),
        headers: headersOf(init),
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      };
      calls.push(call);
      const handler = routes[`${call.method} ${url}`];
      if (!handler) return new Response('not found', { status: 404 });
      return handler(call);
    }),
  );
});

afterEach(() => {
  resetPreferencesForTests();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('applyMergePatch (RFC 7396)', () => {
  it('merges objects, deletes null keys and replaces arrays and scalars', () => {
    expect(
      applyMergePatch(
        { a: 1, b: { c: 1, d: 2 }, e: [1, 2], f: 'x' },
        { a: null, b: { c: null, z: 3 }, e: [3], f: { g: 1 } },
      ),
    ).toEqual({ b: { d: 2, z: 3 }, e: [3], f: { g: 1 } });
    expect(applyMergePatch({ a: 1 }, { b: { c: null } })).toEqual({ a: 1, b: {} });
  });
});

describe('installPreferencesBridge', () => {
  it('publishes a frozen window.__WORKFORT_PREFERENCES__', () => {
    installPreferencesBridge();
    const bridge = window.__WORKFORT_PREFERENCES__!;
    expect(Object.isFrozen(bridge)).toBe(true);
    expect(typeof bridge.get).toBe('function');
    expect(typeof bridge.patch).toBe('function');
    expect(typeof bridge.reset).toBe('function');
    expect(typeof bridge.subscribe).toBe('function');
  });
});

describe('local cache', () => {
  it('reads synchronously from the settings keyed by fort and namespace', () => {
    savedSettings.setItem('workfort:prefs:home:sharkfin', JSON.stringify({ sidebar: 240 }));
    savedSettings.setItem('workfort:prefs:work:sharkfin', JSON.stringify({ sidebar: 300 }));
    register();
    expect(getPreference('sharkfin')).toEqual({ sidebar: 240 });
    expect(getPreference('flow')).toEqual({});
  });

  it('applies patches synchronously, deletes null keys and notifies subscribers', async () => {
    register();
    const seen: unknown[] = [];
    const off = subscribePreference('sharkfin', (v) => seen.push(v));
    void patchPreference('sharkfin', { sidebar: 240, theme: { density: 'compact' } });
    expect(getPreference('sharkfin')).toEqual({ sidebar: 240, theme: { density: 'compact' } });
    void patchPreference('sharkfin', { theme: null });
    expect(getPreference('sharkfin')).toEqual({ sidebar: 240 });
    expect(JSON.parse(savedSettings.getItem('workfort:prefs:home:sharkfin')!)).toEqual({ sidebar: 240 });
    expect(seen).toEqual([{ sidebar: 240, theme: { density: 'compact' } }, { sidebar: 240 }]);
    off();
    void patchPreference('sharkfin', { sidebar: 1 });
    expect(seen).toHaveLength(2);
  });

  it('returns copies that cannot change the cache', () => {
    register();
    void patchPreference('sharkfin', { list: [1] });
    const v = getPreference<{ list: number[] }>('sharkfin');
    v.list.push(2);
    expect(getPreference('sharkfin')).toEqual({ list: [1] });
  });

  it('rejects invalid namespaces and patches safely', async () => {
    register();
    expect(getPreference('Bad NS')).toEqual({});
    expect(subscribePreference('9x', () => {})).toBeTypeOf('function');
    await expect(patchPreference('Bad', { a: 1 })).rejects.toBeInstanceOf(TypeError);
    await expect(patchPreference('a'.repeat(64), { a: 1 })).rejects.toBeInstanceOf(TypeError);
    await expect(patchPreference('ok', [] as never)).rejects.toBeInstanceOf(TypeError);
    await expect(resetPreference('-x')).rejects.toBeInstanceOf(TypeError);
    expect(savedSettings.length).toBe(0);
  });

  it('refuses a value over 16 KiB without changing anything', async () => {
    register();
    await expect(patchPreference('sharkfin', { blob: 'x'.repeat(17 * 1024) })).rejects.toBeInstanceOf(
      RangeError,
    );
    expect(getPreference('sharkfin')).toEqual({});
  });
});

describe('local mode / offline / pre-preferences Hive', () => {
  it('stays in the settings without Hive', async () => {
    register();
    const done = patchPreference('sharkfin', { a: 1 }, { immediate: true });
    await vi.advanceTimersByTimeAsync(PREFERENCES_DEBOUNCE_MS);
    await done;
    expect(calls).toEqual([]);
    expect(getPreference('sharkfin')).toEqual({ a: 1 });
  });

  it('stays local while Hive is disconnected or signed out', async () => {
    state.services = [hive(false)];
    register();
    void patchPreference('sharkfin', { a: 1 }, { immediate: true });
    await settle();
    state.services = [hive(true)];
    state.authenticated = false;
    changed();
    await settle();
    expect(calls).toEqual([]);
  });

  it('falls back silently when Hive answers 404', async () => {
    state.services = [hive()];
    register();
    await settle();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${LIST}`]);
    await patchPreference('sharkfin', { a: 1 }, { immediate: true });
    await vi.advanceTimersByTimeAsync(PREFERENCES_REVALIDATE_MS + 1);
    await revalidatePreferences(true);
    expect(calls).toHaveLength(1);
    expect(getPreference('sharkfin')).toEqual({ a: 1 });
  });

  it('keeps the cache when the network fails and sends the edit later', async () => {
    state.services = [hive()];
    route('GET', LIST, () => json({ preferences: {} }, 200, '"l0"'));
    register();
    await settle();
    let fail = true;
    route('PATCH', NS, (c) => {
      if (fail) throw new TypeError('network');
      return doc(c.body as Record<string, unknown>, 1);
    });
    await patchPreference('sharkfin', { a: 1 }, { immediate: true });
    expect(getPreference('sharkfin')).toEqual({ a: 1 });
    fail = false;
    await vi.advanceTimersByTimeAsync(PREFERENCES_REVALIDATE_MS + 1);
    await revalidatePreferences();
    await settle();
    const patches = calls.filter((c) => c.method === 'PATCH');
    expect(patches).toHaveLength(2);
    expect(patches[1].body).toEqual({ a: 1 });
  });
});

describe('Hive sync', () => {
  beforeEach(() => {
    state.services = [hive()];
  });

  it('hydrates with one GET and stores revisions and the list ETag', async () => {
    const seen: unknown[] = [];
    subscribePreference('sharkfin', (v) => seen.push(v));
    route('GET', LIST, () =>
      json(
        {
          preferences: {
            sharkfin: { value: { sidebar: 300 }, revision: 5, updated_at: 'x' },
            flow: { value: { view: 'board' }, revision: 2, updated_at: 'x' },
          },
        },
        200,
        '"list-1"',
      ),
    );
    register();
    await settle();
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`GET ${LIST}`]);
    expect(getPreference('sharkfin')).toEqual({ sidebar: 300 });
    expect(getPreference('flow')).toEqual({ view: 'board' });
    expect(seen).toEqual([{ sidebar: 300 }]);

    route('PATCH', NS, () => doc({ sidebar: 320 }, 6));
    await patchPreference('sharkfin', { sidebar: 320 }, { immediate: true });
    const patch = calls.at(-1)!;
    expect(patch.headers['if-match']).toBe('"5"');
  });

  it('does not hydrate until signed in', async () => {
    state.authenticated = false;
    route('GET', LIST, () => json({ preferences: {} }, 200, '"l"'));
    register();
    await settle();
    expect(calls).toEqual([]);
    state.authenticated = true;
    changed();
    await settle();
    expect(calls).toHaveLength(1);
  });

  it('debounces patches into one merge-patch PATCH', async () => {
    route('GET', LIST, () =>
      json({ preferences: { sharkfin: { value: { keep: 1, drop: 2 }, revision: 3 } } }, 200, '"l"'),
    );
    route('PATCH', NS, () => doc({ keep: 1, a: 2, b: 1 }, 4));
    register();
    await settle();
    const p1 = patchPreference('sharkfin', { a: 1, drop: null });
    await vi.advanceTimersByTimeAsync(PREFERENCES_DEBOUNCE_MS - 100);
    const p2 = patchPreference('sharkfin', { a: 2, b: 1 });
    await vi.advanceTimersByTimeAsync(PREFERENCES_DEBOUNCE_MS - 100);
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    await Promise.all([p1, p2]);
    const patches = calls.filter((c) => c.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0].url).toBe(NS);
    expect(patches[0].body).toEqual({ a: 2, drop: null, b: 1 });
    expect(patches[0].headers['content-type']).toBe('application/merge-patch+json');
    expect(patches[0].headers['if-match']).toBe('"3"');
    expect(getPreference('sharkfin')).toEqual({ keep: 1, a: 2, b: 1 });
  });

  it('sends at once with immediate', async () => {
    route('GET', LIST, () => json({ preferences: {} }, 200, '"l"'));
    route('PATCH', NS, () => doc({ w: 1 }, 1));
    register();
    await settle();
    await patchPreference('sharkfin', { w: 1 }, { immediate: true });
    const patches = calls.filter((c) => c.method === 'PATCH');
    expect(patches).toHaveLength(1);
    expect(patches[0].headers['if-match']).toBeUndefined();
  });

  it('refetches and retries once on 412', async () => {
    route('GET', LIST, () =>
      json({ preferences: { sharkfin: { value: { a: 1 }, revision: 1 } } }, 200, '"l"'),
    );
    route('GET', NS, () => doc({ a: 1, other: 'device' }, 7));
    route('PATCH', NS, (c) =>
      c.headers['if-match'] === '"7"'
        ? doc({ a: 1, other: 'device', mine: true }, 8)
        : json({ error: 'stale' }, 412, '"7"'),
    );
    register();
    await settle();
    await patchPreference('sharkfin', { mine: true }, { immediate: true });
    expect(calls.slice(1).map((c) => `${c.method} ${c.headers['if-match'] ?? ''}`)).toEqual([
      'PATCH "1"',
      'GET ',
      'PATCH "7"',
    ]);
    expect(calls.at(-1)!.body).toEqual({ mine: true });
    expect(getPreference('sharkfin')).toEqual({ a: 1, other: 'device', mine: true });
  });

  it('gives up after a second 412 and keeps the local value', async () => {
    route('GET', LIST, () =>
      json({ preferences: { sharkfin: { value: {}, revision: 1 } } }, 200, '"l"'),
    );
    route('GET', NS, () => doc({}, 2));
    route('PATCH', NS, () => json({}, 412, '"9"'));
    register();
    await settle();
    await patchPreference('sharkfin', { x: 1 }, { immediate: true });
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(2);
    expect(getPreference('sharkfin')).toEqual({ x: 1 });
  });

  it('revalidates on focus with If-None-Match, throttled, and 304 is a no-op', async () => {
    installPreferencesBridge();
    let list = 0;
    route('GET', LIST, (c) => {
      list++;
      if (c.headers['if-none-match'] === '"l1"') return new Response(null, { status: 304 });
      return json({ preferences: { sharkfin: { value: { a: 1 }, revision: 1 } } }, 200, '"l1"');
    });
    register();
    await settle();
    expect(list).toBe(1);
    const seen: unknown[] = [];
    subscribePreference('sharkfin', (v) => seen.push(v));

    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(list).toBe(1); // throttled

    await vi.advanceTimersByTimeAsync(PREFERENCES_REVALIDATE_MS + 1);
    window.dispatchEvent(new Event('focus'));
    await settle();
    expect(list).toBe(2);
    expect(calls.at(-1)!.headers['if-none-match']).toBe('"l1"');
    expect(seen).toEqual([]);
    expect(getPreference('sharkfin')).toEqual({ a: 1 });

    // Another device changed it.
    route('GET', LIST, () =>
      json({ preferences: { sharkfin: { value: { a: 2 }, revision: 2 } } }, 200, '"l2"'),
    );
    await vi.advanceTimersByTimeAsync(PREFERENCES_REVALIDATE_MS + 1);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(seen).toEqual([{ a: 2 }]);
  });

  it('clears a namespace reset on another device', async () => {
    route('GET', LIST, () =>
      json({ preferences: { sharkfin: { value: { a: 1 }, revision: 1 } } }, 200, '"l1"'),
    );
    register();
    await settle();
    route('GET', LIST, () => json({ preferences: {} }, 200, '"l2"'));
    await revalidatePreferences(true);
    expect(getPreference('sharkfin')).toEqual({});
  });

  it('resets with DELETE', async () => {
    route('GET', LIST, () =>
      json({ preferences: { sharkfin: { value: { a: 1 }, revision: 4 } } }, 200, '"l"'),
    );
    route('DELETE', NS, () => new Response(null, { status: 204 }));
    register();
    await settle();
    const seen: unknown[] = [];
    subscribePreference('sharkfin', (v) => seen.push(v));
    void patchPreference('sharkfin', { b: 1 }); // pending, dropped by the reset
    await resetPreference('sharkfin');
    expect(getPreference('sharkfin')).toEqual({});
    expect(savedSettings.getItem('workfort:prefs:home:sharkfin')).toBeNull();
    expect(seen.at(-1)).toEqual({});
    await vi.advanceTimersByTimeAsync(PREFERENCES_DEBOUNCE_MS * 2);
    expect(calls.slice(1).map((c) => `${c.method} ${c.url}`)).toEqual([`DELETE ${NS}`]);

    // The next write starts from revision 0 (no If-Match).
    route('PATCH', NS, () => doc({ c: 1 }, 1));
    await patchPreference('sharkfin', { c: 1 }, { immediate: true });
    expect(calls.at(-1)!.headers['if-match']).toBeUndefined();
  });

  it('sends a reset made while Hive was unreachable once it is back', async () => {
    let stored = true;
    route('GET', LIST, () =>
      stored
        ? json({ preferences: { sharkfin: { value: { a: 1 }, revision: 2 } } }, 200, '"l1"')
        : json({ preferences: {} }, 200, '"l2"'),
    );
    route('DELETE', NS, () => {
      stored = false;
      return new Response(null, { status: 204 });
    });
    register();
    await settle();
    state.services = [hive(false)];
    changed();
    await resetPreference('sharkfin');
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);

    // Back: the stale server copy must not come back before the DELETE.
    state.services = [hive(true)];
    changed();
    await revalidatePreferences(true);
    await settle();
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.url)).toEqual([NS]);
    expect(getPreference('sharkfin')).toEqual({});
  });

  it('re-keys on fort switch and notifies subscribers', async () => {
    savedSettings.setItem('workfort:prefs:home:sharkfin', JSON.stringify({ a: 'home' }));
    savedSettings.setItem('workfort:prefs:work:sharkfin', JSON.stringify({ a: 'work' }));
    route('GET', LIST, () => json({ preferences: {} }, 200, '"l"'));
    route('GET', '/forts/work/api/hive/v1/me/preferences', () =>
      json({ preferences: { sharkfin: { value: { a: 'work2' }, revision: 3 } } }, 200, '"w"'),
    );
    register();
    await settle();
    const seen: unknown[] = [];
    subscribePreference('sharkfin', (v) => seen.push(v));
    expect(getPreference('sharkfin')).toEqual({ a: 'home' });

    state.fort = 'work';
    changed();
    expect(getPreference('sharkfin')).toEqual({ a: 'work' });
    await settle();
    expect(getPreference('sharkfin')).toEqual({ a: 'work2' });
    expect(seen).toEqual([{ a: 'work' }, { a: 'work2' }]);
    expect(calls.at(-1)!.url).toBe('/forts/work/api/hive/v1/me/preferences');

    void patchPreference('sharkfin', { b: 1 });
    expect(JSON.parse(savedSettings.getItem('workfort:prefs:home:sharkfin')!)).toEqual({ a: 'home' });
  });

  it('sends edits pending at a fort switch to the old fort', async () => {
    route('GET', LIST, () => json({ preferences: {} }, 200, '"l"'));
    route('PATCH', NS, () => doc({ a: 1 }, 1));
    register();
    await settle();
    void patchPreference('sharkfin', { a: 1 });
    state.fort = 'work';
    state.services = [];
    changed();
    await settle();
    expect(calls.filter((c) => c.method === 'PATCH').map((c) => c.url)).toEqual([NS]);
  });

  it('forgets revisions, ETags and timers on sign-out', async () => {
    route('GET', LIST, (c) =>
      c.headers['if-none-match']
        ? new Response(null, { status: 304 })
        : json({ preferences: { sharkfin: { value: { a: 1 }, revision: 2 } } }, 200, '"l"'),
    );
    route('PATCH', NS, () => doc({ a: 1, b: 1 }, 3));
    register();
    await settle();
    void patchPreference('sharkfin', { b: 1 });
    clearPreferencesSession();
    await vi.advanceTimersByTimeAsync(PREFERENCES_DEBOUNCE_MS * 2);
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(0);
    // The cache stays for the next sign-in.
    expect(getPreference('sharkfin')).toEqual({ a: 1, b: 1 });

    // Signed out through the store too: no revisions survive.
    state.authenticated = false;
    changed();
    state.authenticated = true;
    changed();
    await settle();
    const lists = calls.filter((c) => c.method === 'GET');
    expect(lists.at(-1)!.headers['if-none-match']).toBeUndefined();
  });
});
