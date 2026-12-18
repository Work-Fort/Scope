import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush } from 'solid-js';
import { renderAtRoute } from '../test-router';
import AppStore from './app-store';
import { services, stopPolling } from '../stores/services';
import { DEFAULT_CATALOG_URL } from '../lib/app-catalog';
import { catalogOf, exampleApp } from '../lib/app-catalog.fixture';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const record = { id: 'svc_0a1b', name: 'notes', url: 'http://notes:8080', label: 'Notes' };

let calls: { url: string; method: string; body?: unknown }[];
let routes: Record<string, Handler>;
let registered: { name: string; label: string; route: string }[];

function stubFetch() {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url: input, method, body });
      const handler = routes[`${method} ${input}`];
      if (handler) return handler(input, init);
      if (input === '/forts/home/api/services') {
        return json({
          fort: 'home',
          services: registered.map((s) => ({ ...s, ui: true, connected: true })),
          conflicts: [],
        });
      }
      return new Response('not found', { status: 404 });
    }),
  );
}

const $ = <T extends Element = HTMLElement>(sel: string) => document.querySelector<T>(sel);
const click = (sel: string) => {
  const el = $(sel);
  if (!el) throw new Error(`no ${sel}`);
  el.dispatchEvent(new CustomEvent('void-click', { detail: {} }));
  flush();
};
const type = (sel: string, value: string) => {
  const el = $(sel);
  if (!el) throw new Error(`no ${sel}`);
  el.dispatchEvent(new CustomEvent('void-input', { detail: { value } }));
  flush();
};
const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 0));
    flush();
  }
};

describe('App Store', () => {
  let dispose: () => void;

  beforeEach(() => {
    calls = [];
    registered = [];
    routes = {
      [`GET ${DEFAULT_CATALOG_URL}`]: () => json(catalogOf([exampleApp()])),
      'GET /forts/home/api/admin/services': () => json({ services: [record] }),
    };
    stubFetch();
  });

  afterEach(() => {
    dispose?.();
    stopPolling();
    document.body.innerHTML = '';
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  const mount = async () => {
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute('/forts/home/apps', () => <AppStore />, root));
    await settle();
  };

  it('lists catalog apps with search and category filter', async () => {
    routes[`GET ${DEFAULT_CATALOG_URL}`] = () =>
      json(catalogOf([exampleApp(), { ...exampleApp(), id: 'b', name: 'beacon', label: 'Beacon', category: 'operations', tagline: 'Pings' }]));
    await mount();
    expect(document.querySelectorAll('[data-catalog-app]')).toHaveLength(2);

    type('[data-catalog-search]', 'beac');
    expect([...document.querySelectorAll('[data-catalog-app]')].map((e) => e.getAttribute('data-catalog-app'))).toEqual(['beacon']);

    type('[data-catalog-search]', '');
    const select = $<HTMLSelectElement>('[data-catalog-category]')!;
    select.value = 'productivity';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    flush();
    expect([...document.querySelectorAll('[data-catalog-app]')].map((e) => e.getAttribute('data-catalog-app'))).toEqual(['example-app']);
  });

  it('shows a clean empty state for an empty catalog', async () => {
    routes[`GET ${DEFAULT_CATALOG_URL}`] = () => json(catalogOf([]));
    await mount();
    expect($('[data-catalog-empty]')?.textContent).toContain('No apps in this catalog yet');
    expect($('[data-catalog-error]')).toBeNull();
  });

  it('explains a catalog that cannot be fetched', async () => {
    routes[`GET ${DEFAULT_CATALOG_URL}`] = () => {
      throw new TypeError('Failed to fetch');
    };
    await mount();
    expect($('[data-catalog-error]')?.textContent).toContain('Could not reach');
  });

  it('loads a custom catalog URL and remembers it', async () => {
    const custom = 'https://apps.example.com/catalog.json';
    routes[`GET ${custom}`] = () => json(catalogOf([]));
    await mount();
    click('[data-action="catalog-source"]');
    type('[data-catalog-url]', custom);
    click('[data-action="catalog-url-save"]');
    await settle();
    expect(calls.some((c) => c.url === custom)).toBe(true);
    expect($('[data-catalog-empty]')).not.toBeNull();
    expect(localStorage.getItem('workfort:app-store:catalog-url')).toBe(custom);
  });

  it('shows the catalog read-only with a banner for a non-operator (403)', async () => {
    routes['GET /forts/home/api/admin/services'] = () => json({ error: 'operator role required' }, 403);
    await mount();
    expect($('[data-forbidden]')?.textContent).toContain('Fort operator permission required to manage apps');
    expect($('[data-action="add-custom"]')).toBeNull();
    expect(document.querySelectorAll('[data-catalog-app]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-installed]')).toHaveLength(0);
  });

  it('lists registered apps for an operator', async () => {
    await mount();
    const row = $('[data-installed="svc_0a1b"]');
    expect(row?.textContent).toContain('Notes');
    expect(row?.textContent).toContain('http://notes:8080');
  });

  it('probes a custom app, shows the result verbatim and pre-fills the manifest', async () => {
    routes['POST /forts/home/api/admin/services/probe'] = () =>
      json({
        probe_url: 'http://wiki:3000/ui/health',
        connected: true,
        ui: true,
        status_code: 200,
        manifest: { name: 'wiki', label: 'Wiki', route: '/wiki', display: 'nav' },
      });
    await mount();
    click('[data-action="add-custom"]');
    type('[data-field="url"]', 'http://wiki:3000');
    click('[data-action="probe"]');
    await settle();

    expect(calls.find((c) => c.url.endsWith('/probe'))?.body).toEqual({ url: 'http://wiki:3000' });
    expect($('[data-probe="status_code"]')?.textContent).toBe('200');
    expect($<HTMLElement & { value: string }>('[data-field="name"]')!.value).toBe('wiki');
    expect($<HTMLElement & { value: string }>('[data-field="label"]')!.value).toBe('Wiki');
    expect($<HTMLElement & { value: string }>('[data-field="route"]')!.value).toBe('/wiki');
  });

  it('shows a failed probe error as Pylon sent it', async () => {
    routes['POST /forts/home/api/admin/services/probe'] = () =>
      json({ probe_url: 'http://x/ui/health', connected: false, ui: false, status_code: 502, error: 'dial tcp: connection refused' });
    await mount();
    click('[data-action="add-custom"]');
    type('[data-field="url"]', 'http://x');
    click('[data-action="probe"]');
    await settle();
    expect($('[data-probe="error"]')?.textContent).toBe('dial tcp: connection refused');
    expect($('[data-probe="status_code"]')?.textContent).toBe('502');
  });

  it('registers with ?wait=true and refreshes the launcher services at once', async () => {
    routes['POST /forts/home/api/admin/services?wait=true'] = (_u, init) => {
      const spec = JSON.parse(init.body as string);
      registered.push({ name: spec.name, label: spec.label, route: '/wiki' });
      return json({ id: 'svc_ffff', ...spec }, 201);
    };
    await mount();
    click('[data-action="add-custom"]');
    type('[data-field="url"]', 'http://wiki:3000');
    type('[data-field="name"]', 'wiki');
    type('[data-field="label"]', 'Wiki');
    click('[data-action="save"]');
    await settle();

    const post = calls.find((c) => c.method === 'POST' && c.url.includes('?wait=true'));
    expect(post?.body).toEqual({ url: 'http://wiki:3000', name: 'wiki', label: 'Wiki' });
    expect(calls.some((c) => c.url === '/forts/home/api/services')).toBe(true);
    expect(services().map((s) => s.name)).toContain('wiki');
  });

  it('refuses to save an invalid form', async () => {
    await mount();
    click('[data-action="add-custom"]');
    type('[data-field="url"]', 'not a url');
    type('[data-field="name"]', 'Bad_Name');
    click('[data-action="save"]');
    await settle();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('edits with PUT ?wait=true', async () => {
    routes['PUT /forts/home/api/admin/services/svc_0a1b?wait=true'] = (_u, init) =>
      json({ ...record, ...JSON.parse(init.body as string) });
    await mount();
    click('[data-installed="svc_0a1b"] [data-action="edit"]');
    type('[data-field="label"]', 'Team Notes');
    click('[data-action="save"]');
    await settle();
    const put = calls.find((c) => c.method === 'PUT');
    expect(put?.url).toBe('/forts/home/api/admin/services/svc_0a1b?wait=true');
    expect(put?.body).toMatchObject({ name: 'notes', url: 'http://notes:8080', label: 'Team Notes' });
  });

  it('removes an app after confirmation and refreshes', async () => {
    routes['DELETE /forts/home/api/admin/services/svc_0a1b'] = () => {
      routes['GET /forts/home/api/admin/services'] = () => json({ services: [] });
      return new Response(null, { status: 204 });
    };
    await mount();
    click('[data-installed="svc_0a1b"] [data-action="delete"]');
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    click('[data-action="confirm-delete"]');
    await settle();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(true);
    expect(calls.some((c) => c.url === '/forts/home/api/services')).toBe(true);
    expect($('[data-installed="svc_0a1b"]')).toBeNull();
  });

  it('generates compose and .env for a catalog app and hands off to registration', async () => {
    await mount();
    ($('[data-catalog-app="example-app"] void-card-title button') as HTMLButtonElement).click();
    flush();
    expect($('[data-deploy-pending]')).not.toBeNull();
    type('[data-oidc="issuer"]', 'https://id.example.com');
    type('[data-oidc="audience"]', 'workfort');
    type('[data-oidc="jwksUrl"]', 'http://id:8080/jwks');
    type('[data-bind="library"]', '/srv/library');
    expect($('[data-compose]')?.textContent).toContain('"/srv/library:/library:ro"');
    const env = $('[data-env-file]')?.textContent ?? '';
    expect(env).toContain('OIDC_ISSUER=https://id.example.com');
    expect(env).toMatch(/MEDIA_SIGNING_KEY=[0-9a-f]{64}/);
    expect($('[data-env="MEDIA_SIGNING_KEY"]')?.getAttribute('type')).toBe('password');

    type('[data-register-host]', 'apps.lan');
    click('[data-action="register-instance"]');
    expect($<HTMLElement & { value: string }>('[data-field="url"]')!.value).toBe('http://apps.lan:8080');
    expect($<HTMLElement & { value: string }>('[data-field="name"]')!.value).toBe('example-app');
  });
});

describe('App Store Phase B hook', () => {
  it('offers a local launch only when a backend is installed, then registers its URL', async () => {
    const { setAppLauncherBackend } = await import('../lib/app-deploy');
    calls = [];
    registered = [];
    routes = {
      [`GET ${DEFAULT_CATALOG_URL}`]: () => json(catalogOf([exampleApp()])),
      'GET /forts/home/api/admin/services': () => json({ services: [] }),
    };
    stubFetch();
    const launch = vi.fn(async () => ({ url: 'http://127.0.0.1:41234' }));
    setAppLauncherBackend({ launch });
    const root = document.createElement('div');
    document.body.append(root);
    const { dispose } = renderAtRoute('/forts/home/apps', () => <AppStore />, root);
    await settle();
    try {
      ($('[data-catalog-app="example-app"] void-card-title button') as HTMLButtonElement).click();
      flush();
      for (const [k, v] of [['issuer', 'https://id'], ['audience', 'a'], ['jwksUrl', 'http://j']]) type(`[data-oidc="${k}"]`, v);
      type('[data-bind="library"]', '/srv/library');
      click('[data-action="launch-local"]');
      await settle();
      expect(launch).toHaveBeenCalledOnce();
      expect($<HTMLElement & { value: string }>('[data-field="url"]')!.value).toBe('http://127.0.0.1:41234');
    } finally {
      setAppLauncherBackend(null);
      dispose();
      stopPolling();
      document.body.innerHTML = '';
      localStorage.clear();
      vi.unstubAllGlobals();
    }
  });
});
