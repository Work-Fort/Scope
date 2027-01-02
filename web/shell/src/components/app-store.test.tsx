import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from '../lib/saved-settings.fixture';
import { flush } from 'solid-js';
import { renderAtRoute } from '../test-router';
import AppStore from './app-store';
import { TILE_COLORS, tileColor } from './app-icon';
import { services, startPolling, stopPolling } from '../stores/services';
import { DEFAULT_CATALOG_URL } from '../lib/app-catalog';
import { catalogOf, exampleApp } from '../lib/app-catalog.fixture';
import { SHELL_LIBRARIES } from '../lib/version';
import { setAppLauncherBackend, type LocalAppStatus } from '../lib/app-deploy';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const record = { id: 'svc_0a1b', name: 'notes', url: 'http://notes:8080', label: 'Notes' };

let calls: { url: string; method: string; body?: unknown }[];
let routes: Record<string, Handler>;
let registered: { name: string; label: string; route: string }[];
/** What the Pylon of the fort `home` tells of its tokens. */
let tokenDefaults: { oidc_audience?: string; oidc_jwks_url?: string } = {};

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
          ...tokenDefaults,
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
/** Chooses an item of a row's three-dot menu. */
const choose = (sel: string) => {
  const el = $(sel);
  if (!el?.matches('void-dropdown-menu-item')) throw new Error(`no menu item ${sel}`);
  el.dispatchEvent(new CustomEvent('void-select', { bubbles: true, detail: {} }));
  flush();
};
/** What a row shows inline, by accessible name, and what its three-dot menu has. */
const controls = (row: string) => ({
  inline: [...document.querySelectorAll(`${row} void-actions void-button`)].map((b) => b.getAttribute('aria-label') ?? b.textContent!.trim()),
  menu: [...$(`${row} void-dropdown-menu-content`)!.children].map((el) => el.textContent!.trim() || el.localName),
  destructive: [...document.querySelectorAll(`${row} void-dropdown-menu-item[destructive]`)].map((el) => el.textContent!.trim()),
});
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
    savedSettings.clear();
    vi.unstubAllGlobals();
  });

  let history: ReturnType<typeof renderAtRoute>['history'];
  const mount = async (path = '/forts/home/apps') => {
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose, history } = renderAtRoute(path, () => <AppStore />, root, '/apps/:app?'));
    await settle();
  };
  const current = () => [...document.querySelectorAll('void-sidebar a[aria-current="page"]')].map((a) => a.getAttribute('data-view-link'));
  const shownViews = () => [...document.querySelectorAll<HTMLElement>('[data-view]')].filter((v) => !v.hidden).map((v) => v.dataset.view);

  it('switches between Catalog, Installed and Hosted services in the sidebar, without tabs', async () => {
    await mount();
    expect($('void-tabs')).toBeNull();
    expect($('void-shell[nav="side"] > void-sidebar > void-nav-links')).not.toBeNull();
    expect($('void-sidebar')!.getAttribute('aria-label')).toBe('Apps');
    expect($('h1')!.textContent).toBe('Apps');
    const links = [...document.querySelectorAll('void-nav-links a')];
    expect(links.map((a) => a.textContent)).toEqual(['Catalog', 'Installed1', 'Hosted services']);
    expect(links.every((a) => a.querySelector('svg[aria-hidden="true"]'))).toBe(true);
    expect([current(), shownViews()]).toEqual([['catalog'], ['catalog']]);
    for (const [view, path] of [['installed', '?installed='], ['hosted', '?hosted='], ['catalog', '']] as const) {
      $(`[data-view-link="${view}"]`)!.click();
      await settle();
      expect(history.get()).toBe(`/forts/home/apps${path}`);
      expect([current(), shownViews()]).toEqual([[view], [view]]);
    }
  });

  it('opens the section a link names', async () => {
    await mount('/forts/home/apps?hosted=ledger');
    expect([current(), shownViews()]).toEqual([['hosted'], ['hosted']]);
    expect($<HTMLElement & { value: string }>('.hosted-services void-input')!.value).toBe('ledger');
    dispose();
    await mount('/forts/home/apps?installed=');
    expect([current(), shownViews()]).toEqual([['installed'], ['installed']]);
    dispose();
    await mount('/forts/home/apps?q=nothing');
    expect([current(), shownViews()]).toEqual([['catalog'], ['catalog']]);
    expect(document.querySelectorAll('[data-catalog-app]')).toHaveLength(0);
  });

  it('says nothing about the catalog source while the catalog loads fine', async () => {
    await mount();
    expect($('[data-action="catalog-source"]')).toBeNull();
    expect($('[data-catalog-error]')).toBeNull();
    expect($('void-shell')!.textContent).not.toMatch(/catalog source|updated|catalog\.json/i);
  });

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

  it('shows version, author and an Installed dot, and no badges but the tags', async () => {
    routes[`GET ${DEFAULT_CATALOG_URL}`] = () =>
      json(catalogOf([exampleApp(), { ...exampleApp(), id: 'n', name: 'notes', label: 'Notes' }]));
    await mount();
    expect($('[data-catalog-app="notes"] [data-app-meta]')?.textContent).toBe('v0.1.0 by Example Org');
    expect($('[data-catalog-app="notes"] void-state[data-app-installed]')?.textContent).toBe('Installed');
    expect($('[data-catalog-app="example-app"] [data-app-installed]')).toBeNull();
    expect(document.querySelectorAll('[data-catalog-app] void-badge:not([data-app-tag])')).toHaveLength(0);
  });

  it('shows two tags, and a ⋯ with all of them only for an app with more, without opening the app', async () => {
    const entry = (name: string, tags?: string[]) => ({ ...exampleApp(), id: name, name, label: name, category: 'chat', tags });
    routes[`GET ${DEFAULT_CATALOG_URL}`] = () =>
      json(catalogOf([entry('none'), entry('two', ['agents', 'chat']), entry('many', ['search', 'files', 'agents'])]));
    await mount();
    const tags = (sel: string) => [...document.querySelectorAll(`${sel} [data-app-tag]`)].map((e) => e.textContent);
    const direct = (name: string) => [...$(`[data-catalog-app="${name}"] [data-app-tags]`)!.children].filter((e) => e.matches('[data-app-tag]')).map((e) => e.textContent);
    expect(direct('none')).toEqual(['chat']);
    expect(direct('two')).toEqual(['chat', 'agents']);
    expect(direct('many')).toEqual(['chat', 'agents']);
    expect($('[data-catalog-app="none"] [data-action="all-tags"]')).toBeNull();
    expect($('[data-catalog-app="two"] [data-action="all-tags"]')).toBeNull();
    expect(tags('[data-catalog-app="many"] [data-all-tags]')).toEqual(['chat', 'agents', 'files', 'search']);

    const more = $('[data-catalog-app="many"] [data-action="all-tags"]')!;
    expect(more.closest('void-popover')?.getAttribute('align')).toBe('end');
    expect(more.getAttribute('aria-label')).toBe('All tags for many');
    more.click();
    flush();
    expect($('.app-store-dialog')).toBeNull();
  });

  it('gives an app without a working icon a coloured tile that stays the same', async () => {
    const entry = (name: string, icon_url?: string) => ({ ...exampleApp(), id: name, name, label: name, icon_url });
    routes[`GET ${DEFAULT_CATALOG_URL}`] = () =>
      json(catalogOf([entry('beacon'), entry('ledger'), entry('wiki', 'https://apps.example.org/icon.svg')]));
    await mount();
    const tile = (name: string) => $(`[data-catalog-app="${name}"] .app-icon`)!;
    expect(tile('beacon').dataset.iconTile).toBe(tileColor('beacon'));
    expect(tile('beacon').style.backgroundColor).not.toBe('');
    expect(tile('beacon').textContent).toBe('B');
    expect(tile('beacon').dataset.iconTile).not.toBe(tile('ledger').dataset.iconTile);
    expect(tile('wiki').dataset.iconTile).toBeUndefined();
    tile('wiki').querySelector('img')!.dispatchEvent(new Event('error'));
    flush();
    expect(tile('wiki').dataset.iconTile).toBe(tileColor('wiki'));
    const colors = Array.from({ length: 100 }, (_, i) => tileColor(`app-${i}`));
    expect(new Set(colors)).toEqual(new Set(TILE_COLORS));
  });

  it('shows a clean empty state for an empty catalog', async () => {
    routes[`GET ${DEFAULT_CATALOG_URL}`] = () => json(catalogOf([]));
    await mount();
    expect($('[data-catalog-empty]')?.textContent).toContain('No apps in this catalog yet');
    expect($('[data-catalog-empty]')?.textContent).not.toContain('catalog.json');
    expect($('[data-catalog-error]')).toBeNull();
  });

  it('explains a catalog that cannot be fetched', async () => {
    routes[`GET ${DEFAULT_CATALOG_URL}`] = () => {
      throw new TypeError('Failed to fetch');
    };
    await mount();
    expect($('[data-catalog-error]')?.textContent).toContain('Could not reach');
    // At the top: nothing of the catalog comes before it.
    expect($('[data-view="catalog"]')!.firstElementChild).toBe($('[data-catalog-error]'));
    const actions = [...document.querySelectorAll('[data-catalog-error] void-button')];
    expect(actions.map((b) => [b.textContent, b.getAttribute('variant')])).toEqual([['Retry', 'outline']]);
    expect($('[data-catalog-error] void-alert-title')?.textContent).toBe('Could not load WorkFort');

    routes[`GET ${DEFAULT_CATALOG_URL}`] = () => json(catalogOf([exampleApp()]));
    click('[data-action="catalog-retry"]');
    await settle();
    expect($('[data-catalog-error]')).toBeNull();
    expect(document.querySelectorAll('[data-catalog-app]')).toHaveLength(1);
  });

  it('ignores a catalog address that this browser saved earlier', async () => {
    savedSettings.setItem('workfort:app-store:catalog-url', 'http://apps.lan/catalog.json');
    await mount();
    expect($('[data-catalog-app="example-app"]')).not.toBeNull();
    expect(calls.some((c) => c.url.includes('apps.lan'))).toBe(false);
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
    choose('[data-installed="svc_0a1b"] [data-action="edit"]');
    type('[data-field="label"]', 'Team Notes');
    click('[data-action="save"]');
    await settle();
    const put = calls.find((c) => c.method === 'PUT');
    expect(put?.url).toBe('/forts/home/api/admin/services/svc_0a1b?wait=true');
    expect(put?.body).toMatchObject({ name: 'notes', url: 'http://notes:8080', label: 'Team Notes' });
  });

  it('keeps only the three-dot menu inline for a remote app, with Remove last', async () => {
    await mount();
    expect(controls('[data-installed="svc_0a1b"]')).toEqual({
      inline: ['More actions for Notes'],
      menu: ['Edit', 'void-dropdown-menu-separator', 'Remove'],
      destructive: ['Remove'],
    });
  });

  it('removes an app after confirmation and refreshes', async () => {
    routes['DELETE /forts/home/api/admin/services/svc_0a1b'] = () => {
      routes['GET /forts/home/api/admin/services'] = () => json({ services: [] });
      return new Response(null, { status: 204 });
    };
    await mount();
    choose('[data-installed="svc_0a1b"] [data-action="delete"]');
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    click('[data-action="confirm-delete"]');
    await settle();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(true);
    expect(calls.some((c) => c.url === '/forts/home/api/services')).toBe(true);
    expect($('[data-installed="svc_0a1b"]')).toBeNull();
  });

  describe('setup window for another server', () => {
    const TOKENS = 'GET /forts/home/api/token-settings';
    const OIDC = 'workfort:app-store:oidc:home';
    const value = (sel: string) => $<HTMLElement & { value: string }>(sel)!.value;
    const error = (sel: string) => $(sel)!.closest('void-field')!.getAttribute('error');
    const said = (sel: string) => $(sel)?.textContent;
    const buttons = () => [...document.querySelectorAll('.app-store-dialog void-dialog-actions void-button')].map((b) => b.textContent!.trim());
    const leave = (sel: string) => {
      vi.spyOn(document, 'hasFocus').mockReturnValue(true);
      $(sel)!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      flush();
    };
    const press = async (action: string) => {
      click(`.app-store-dialog [data-action="${action}"]`);
      await settle();
    };
    const toggleAdvanced = () => {
      $<HTMLButtonElement>('[data-action="advanced"]')!.click();
      flush();
    };
    const open = async () => {
      await mount('/forts/home/apps/example-app');
      click('[data-action="install"]');
      await settle();
    };

    beforeEach(() => {
      routes[TOKENS] = () => json({ issuer_url: 'https://id.example.com', jwks_url: 'https://id.example.com/jwks' });
    });
    afterEach(() => {
      tokenDefaults = {};
      vi.restoreAllMocks();
    });

    // The connected fort's half; the embedded one's is under "App Store on Local WorkFort".
    describe('TestInstallOIDCDefaultsEmbeddedConnectedFlowWorker', () => {
      const asked = () => [...document.querySelectorAll('[data-oidc]')].map((e) => e.getAttribute('data-oidc'));
      const envFile = () => {
        if (!$('[data-file=".env"] [data-preview]')) click('[data-file=".env"] [data-action="preview"]');
        return said('[data-file=".env"] [data-preview]');
      };

      it('fills in what Pylon tells on the first install of a non-operator, and takes other values', async () => {
        tokenDefaults = { oidc_audience: 'fort-apps', oidc_jwks_url: 'https://keys.example.com/jwks.json' };
        routes['GET /forts/home/api/admin/services'] = () => json({ error: 'operator role required' }, 403);
        await open();
        expect(said('[data-step]')).toBe('Step 1 of 2');
        expect(said('[data-step-text]')).toBe('WorkFort fills in the rest.');
        expect(asked()).toEqual([]);
        toggleAdvanced();
        expect(asked()).toEqual(['issuer', 'audience', 'jwksUrl']);
        expect(value('[data-oidc="audience"]')).toBe('fort-apps');
        // Over what the issuer says of itself.
        expect(value('[data-oidc="jwksUrl"]')).toBe('https://keys.example.com/jwks.json');
        type('[data-bind="library"]', '/srv/library');
        await press('next');
        expect(said('[data-step]')).toBe('Step 2 of 2');
        expect(envFile()).toContain('OIDC_AUDIENCE=fort-apps');
        // Nothing was entered, so nothing is kept that could go stale.
        expect(savedSettings.getItem(OIDC)).toBeNull();

        await press('back');
        if (!$('[data-oidc="audience"]')) toggleAdvanced();
        type('[data-oidc="audience"]', 'other-apps');
        type('[data-oidc="jwksUrl"]', 'https://other.example.com/jwks');
        await press('next');
        const env = envFile();
        expect(env).toContain('OIDC_ISSUER=https://id.example.com');
        expect(env).toContain('OIDC_AUDIENCE=other-apps');
        expect(env).toContain('OIDC_JWKS_URL=https://other.example.com/jwks');
      });

      it('does not wait for the issuer to show that the audience is known', async () => {
        tokenDefaults = { oidc_audience: 'fort-apps', oidc_jwks_url: 'https://keys.example.com/jwks.json' };
        let answer!: (r: Response) => void;
        routes[TOKENS] = () => new Promise<Response>((r) => { answer = r; });
        await open();
        expect(said('[data-step-text]')).toBe('WorkFort fills in the rest.');
        expect(asked()).toEqual([]);
        answer(json({ issuer_url: 'https://id.example.com' }));
        await settle();
        expect(asked()).toEqual([]);
      });

      it('goes on with the saved audience and the issuer when Pylon tells nothing', async () => {
        savedSettings.setItem(OIDC, JSON.stringify({ audience: 'saved-apps' }));
        await open();
        expect(asked()).toEqual([]);
        toggleAdvanced();
        expect(value('[data-oidc="audience"]')).toBe('saved-apps');
        expect(value('[data-oidc="jwksUrl"]')).toBe('https://id.example.com/jwks');
      });

      it('asks for the audience when Pylon tells only the address of the keys', async () => {
        tokenDefaults = { oidc_jwks_url: 'https://keys.example.com/jwks.json' };
        await open();
        expect(asked()).toEqual(['audience']);
        expect($('[data-step-text]')).toBeNull();
      });
    });

    it('asks for the audience the first time only, and never shows an error before a field was left', async () => {
      await open();
      expect(said('[data-step]')).toBe('Step 1 of 3');
      expect($('[data-step-text]')).toBeNull();
      expect([...document.querySelectorAll('[data-oidc]')].map((e) => e.getAttribute('data-oidc'))).toEqual(['audience']);
      expect($('.app-store-dialog void-field[error]')).toBeNull();
      expect(buttons()).toEqual(['Cancel', 'Next']);

      leave('[data-bind="library"]');
      expect(error('[data-bind="library"]')).toBe('Enter a folder');
      expect(error('[data-oidc="audience"]')).toBeNull();
      await press('next');
      expect(error('[data-oidc="audience"]')).toBe('Required');
      expect(said('[data-step]')).toBe('Step 1 of 3');

      type('[data-bind="library"]', '/srv/library');
      type('[data-oidc="audience"]', 'workfort');
      expect($('.app-store-dialog void-field[error]')).toBeNull();
      await press('next');
      expect(said('[data-step]')).toBe('Step 2 of 3');
      expect(JSON.parse(savedSettings.getItem(OIDC)!)).toEqual({ audience: 'workfort' });

      dispose();
      await open();
      expect(said('[data-step-text]')).toBe('WorkFort fills in the rest.');
      expect($('[data-oidc]')).toBeNull();
      toggleAdvanced();
      expect(value('[data-oidc="issuer"]')).toBe('https://id.example.com');
      expect(value('[data-oidc="audience"]')).toBe('workfort');
      expect(value('[data-oidc="jwksUrl"]')).toBe('https://id.example.com/jwks');
      // What only repeats these is left out.
      expect([...document.querySelectorAll('[data-env]')].map((e) => e.getAttribute('data-env'))).toEqual(['MEDIA_SIGNING_KEY']);
      toggleAdvanced();
      expect($('[data-oidc]')).toBeNull();
    });

    it('asks for all that the fort does not tell', async () => {
      delete routes[TOKENS];
      await open();
      expect([...document.querySelectorAll('[data-oidc]')].map((e) => e.getAttribute('data-oidc'))).toEqual(['issuer', 'audience', 'jwksUrl']);
      type('[data-oidc="issuer"]', 'id.example.com');
      leave('[data-oidc="issuer"]');
      expect(error('[data-oidc="issuer"]')).toBe('Use an http:// or https:// address');
    });

    it('asks for the one address that only works where the Fort runs, with its key address', async () => {
      savedSettings.setItem(OIDC, JSON.stringify({ audience: 'workfort' }));
      routes[TOKENS] = () => json({ issuer_url: 'https://id.example.com', jwks_url: 'http://pylon:18000/jwks' });
      await open();
      expect([...document.querySelectorAll('[data-oidc]')].map((e) => e.getAttribute('data-oidc'))).toEqual(['issuer', 'jwksUrl']);
      expect($('[data-step-text]')).toBeNull();
      expect(said('[data-address-note]')).toBe('The JWKS URL only works on the computer that runs this Fort. Enter an address that the other server can reach.');
      type('[data-bind="library"]', '/srv/library');
      type('[data-oidc="jwksUrl"]', 'https://id.example.com/jwks');
      await press('next');
      expect(said('[data-step]')).toBe('Step 2 of 3');

      // The address entered is kept for the next app.
      dispose();
      await open();
      expect($('[data-oidc]')).toBeNull();
      expect($('[data-address-note]')).toBeNull();
      expect(said('[data-step-text]')).toBe('WorkFort fills in the rest.');
    });

    it('opens Advanced settings when something there is wrong', async () => {
      savedSettings.setItem(OIDC, JSON.stringify({ audience: 'workfort' }));
      await open();
      type('[data-bind="library"]', '/srv/library');
      toggleAdvanced();
      type('[data-oidc="jwksUrl"]', '');
      toggleAdvanced();
      await press('next');
      expect(said('[data-step]')).toBe('Step 1 of 3');
      expect(error('[data-oidc="jwksUrl"]')).toBe('Required');
    });

    it('goes from the settings to the files to adding the app', async () => {
      savedSettings.setItem(OIDC, JSON.stringify({ audience: 'workfort' }));
      const write = vi.fn(async () => {});
      vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText: write } }));
      routes['POST /forts/home/api/admin/services?wait=true'] = (_u, init) => json({ id: 'svc_new', ...JSON.parse(init.body as string) }, 201);
      await open();
      type('[data-bind="library"]', '/srv/library');
      await press('next');
      expect(said('[data-step-text]')).toBe('Save these two files in one folder on the server.');
      expect([...document.querySelectorAll('[data-file]')].map((e) => e.getAttribute('data-file'))).toEqual(['docker-compose.yml', '.env']);
      expect($('[data-preview]')).toBeNull();
      click('[data-file="docker-compose.yml"] [data-action="preview"]');
      expect(said('[data-file="docker-compose.yml"] [data-preview]')).toContain('"/srv/library:/library:ro"');
      click('[data-file=".env"] [data-action="copy"]');
      await settle();
      const env = (write.mock.calls[0] as unknown as [string])[0];
      expect(env).toContain('OIDC_ISSUER=https://id.example.com');
      expect(env).toContain('OIDC_AUDIENCE=workfort');
      expect(env).toMatch(/MEDIA_SIGNING_KEY=[0-9a-f]{64}/);
      expect(said('[data-file=".env"] [data-action="copy"]')).toBe('Copied');
      expect(value('[data-command]')).toBe('docker compose up -d');
      expect($('[data-ask-operator]')).toBeNull();
      expect(buttons()).toEqual(['Back', 'Next']);

      await press('next');
      expect(said('[data-step]')).toBe('Step 3 of 3');
      expect(buttons()).toEqual(['Back', 'Add app']);
      expect(value('[data-app-address]')).toBe('http://example-app:8080');
      type('[data-app-address]', '');
      expect($('.app-store-dialog void-field[error]')).toBeNull();
      await press('add-app');
      expect(error('[data-app-address]')).toBe('Required');
      expect(calls.some((c) => c.method === 'POST')).toBe(false);

      type('[data-app-address]', 'http://apps.lan:8080');
      await press('add-app');
      expect(calls.find((c) => c.method === 'POST')?.body).toEqual({ name: 'example-app', label: 'Example App', url: 'http://apps.lan:8080' });
      expect($('.app-store-dialog [data-step]')).toBeNull();
      expect(shownViews()).toEqual(['installed']);
    });

    it('keeps the window open with the reason when the app cannot be added', async () => {
      savedSettings.setItem(OIDC, JSON.stringify({ audience: 'workfort' }));
      routes['POST /forts/home/api/admin/services?wait=true'] = () => json({ error: 'the name is taken' }, 409);
      await open();
      type('[data-bind="library"]', '/srv/library');
      await press('next');
      await press('next');
      await press('add-app');
      expect(said('[data-install-error]')).toBe('the name is taken');
      expect(said('[data-step]')).toBe('Step 3 of 3');
    });

    it('has two steps for a non-operator, and one file for an app without variables', async () => {
      routes['GET /forts/home/api/admin/services'] = () => json({ error: 'operator role required' }, 403);
      const plain = exampleApp();
      routes[`GET ${DEFAULT_CATALOG_URL}`] = () => json(catalogOf([{ ...plain, container: { ...plain.container, env: [] } }]));
      await open();
      expect(said('[data-step]')).toBe('Step 1 of 2');
      expect(said('[data-step-text]')).toBe('WorkFort fills in the rest.');
      expect(calls.some((c) => c.url.endsWith('/token-settings'))).toBe(false);
      type('[data-bind="library"]', '/srv/library');
      await press('next');
      expect(said('[data-step]')).toBe('Step 2 of 2');
      expect(said('[data-step-text]')).toBe('Save this file in a folder on the server.');
      expect([...document.querySelectorAll('[data-file]')].map((e) => e.getAttribute('data-file'))).toEqual(['docker-compose.yml']);
      expect(said('[data-ask-operator]')).toBe('Ask a Fort operator to add the running app to WorkFort.');
      expect(buttons()).toEqual(['Back', 'Done']);
      expect(document.querySelector('.app-store-dialog')!.textContent).not.toMatch(/\u2014|Scope/);
      await press('done');
      expect($('.app-store-dialog [data-step]')).toBeNull();
    });
  });

  describe('apps delisted from the catalog', () => {
    const INSTALLS = 'workfort:app-store:installs:home';
    const NOTE = 'No longer listed in the catalog. It stays registered until you remove it.';
    const core = { id: 'svc_c0re', name: 'flow', url: 'http://flow:17200', label: 'Flow' };
    const installed = { service: 'svc_0a1b', catalog: DEFAULT_CATALOG_URL, id: 'notes-id', name: 'notes' };
    const remember = (over = {}) => savedSettings.setItem(INSTALLS, JSON.stringify([{ ...installed, ...over }]));
    const flagged = () => document.querySelectorAll('[data-delisted], [data-delisted-note]').length;

    beforeEach(() => {
      routes['GET /forts/home/api/admin/services'] = () => json({ services: [record, core] });
    });

    it('warns about an app that came from the catalog, and Remove works', async () => {
      remember();
      routes['DELETE /forts/home/api/admin/services/svc_0a1b'] = () => {
        routes['GET /forts/home/api/admin/services'] = () => json({ services: [core] });
        return new Response(null, { status: 204 });
      };
      await mount();
      expect($('[data-installed="svc_0a1b"] [data-delisted]')?.textContent).toBe('Delisted');
      expect($('[data-installed="svc_0a1b"] [data-delisted-note]')?.textContent).toBe(NOTE);
      expect($('[data-installed="svc_c0re"] [data-delisted]')).toBeNull();
      expect(calls.some((c) => c.method !== 'GET')).toBe(false);

      choose('[data-installed="svc_0a1b"] [data-action="delete"]');
      click('[data-action="confirm-delete"]');
      await settle();
      expect($('[data-installed="svc_0a1b"]')).toBeNull();
      expect(savedSettings.getItem(INSTALLS)).toBeNull();
    });

    it('never flags core services and custom apps', async () => {
      await mount();
      expect(document.querySelectorAll('[data-installed]')).toHaveLength(2);
      expect(flagged()).toBe(0);
    });

    it('does not flag an app from another catalog, or a new service with the same name', async () => {
      remember({ catalog: 'https://apps.example.com/catalog.json' });
      await mount();
      expect(flagged()).toBe(0);
      dispose();
      remember({ service: 'svc_older' });
      await mount();
      expect(flagged()).toBe(0);
    });

    it('does not flag an app whose entry was renamed or left out as invalid', async () => {
      remember();
      routes[`GET ${DEFAULT_CATALOG_URL}`] = () => json(catalogOf([{ ...exampleApp(), id: 'notes-id', name: 'notebook' }]));
      await mount();
      expect(flagged()).toBe(0);
      dispose();
      routes[`GET ${DEFAULT_CATALOG_URL}`] = () => json(catalogOf([{ ...exampleApp(), id: 'x', name: 'notes', version: 2 }]));
      await mount();
      expect($('[data-catalog-warnings]')).not.toBeNull();
      expect(flagged()).toBe(0);
    });

    it('shows nothing while the catalog loads or when it fails', async () => {
      remember();
      let answer!: (r: Response) => void;
      routes[`GET ${DEFAULT_CATALOG_URL}`] = () => new Promise<Response>((r) => { answer = r; });
      await mount();
      expect($('[data-installed="svc_0a1b"]')).not.toBeNull();
      expect(flagged()).toBe(0);
      answer(json({}, 503));
      await settle();
      expect($('[data-catalog-error]')).not.toBeNull();
      expect(flagged()).toBe(0);
    });

    it('judges an app by the source it came from, once that has loaded', async () => {
      const custom = 'https://apps.example.com/catalog.json';
      remember({ catalog: custom });
      let answer!: (r: Response) => void;
      routes[`GET ${custom}`] = () => new Promise<Response>((r) => { answer = r; });
      routes['GET /forts/home/api/catalog-sources'] = () => json({
        catalog_sources: [{ id: 'workfort-official', name: 'WorkFort', url: DEFAULT_CATALOG_URL }, { id: 'src_1', name: 'Company', url: custom }],
      });
      await mount();
      expect(document.querySelectorAll('[data-catalog-app]')).toHaveLength(1);
      expect(flagged()).toBe(0);
      answer(json(catalogOf([])));
      await settle();
      expect($('[data-installed="svc_0a1b"] [data-delisted]')).not.toBeNull();
    });

    it('records an app registered from its catalog entry, but not a custom app', async () => {
      const list: unknown[] = [];
      routes['GET /forts/home/api/admin/services'] = () => json({ services: list });
      routes['POST /forts/home/api/admin/services?wait=true'] = (_u, init) => {
        const rec = { id: `svc_${list.length}`, ...JSON.parse(init.body as string) };
        list.push(rec);
        return json(rec, 201);
      };
      await mount();
      click('[data-action="add-custom"]');
      type('[data-field="url"]', 'http://wiki:3000');
      type('[data-field="name"]', 'wiki');
      click('[data-action="save"]');
      await settle();
      expect(savedSettings.getItem(INSTALLS)).toBeNull();

      $('[data-catalog-app="example-app"] void-card-title a')!.click();
      await settle();
      click('[data-action="install"]');
      await settle();
      type('[data-oidc="issuer"]', 'https://id.example.com');
      type('[data-oidc="audience"]', 'workfort');
      type('[data-oidc="jwksUrl"]', 'https://id.example.com/jwks');
      type('[data-bind="library"]', '/srv/library');
      for (const action of ['next', 'next', 'add-app']) {
        click(`[data-action="${action}"]`);
        await settle();
      }
      expect(JSON.parse(savedSettings.getItem(INSTALLS)!)).toEqual([
        { service: 'svc_1', catalog: DEFAULT_CATALOG_URL, id: 'example-app', name: 'example-app', source_id: 'workfort-official', label: 'Example App' },
      ]);
      expect(flagged()).toBe(0);

      dispose();
      routes[`GET ${DEFAULT_CATALOG_URL}`] = () => json(catalogOf([]));
      await mount();
      expect($('[data-installed="svc_1"] [data-delisted]')).not.toBeNull();
      expect($('[data-installed="svc_0"] [data-delisted]')).toBeNull();
    });
  });
});

describe('App Store on Local WorkFort (Phase B)', () => {
  let dispose: (() => void) | undefined;
  const localRecord = { id: 'svc_10ca', name: 'example-app', url: 'http://workfort-app-example-app:8080', label: 'Example App' };

  const backendMock = (apps: LocalAppStatus[] = []) => ({
    launch: vi.fn(async () => ({ url: 'http://workfort-app-example-app:8080' })),
    oidcContext: vi.fn(async () => ({
      issuer: 'http://127.0.0.1:16180',
      audience: 'workfort-local',
      jwksUrl: 'http://pylon:18000/.well-known/jwks.json',
    })),
    pickDirectory: vi.fn(async () => '/home/me/library'),
    list: vi.fn(async () => apps),
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    logs: vi.fn(async () => 'listening on :8080\nready'),
    uninstall: vi.fn(async () => {}),
  });

  const status = (state: LocalAppStatus['state'], name = 'example-app'): LocalAppStatus => ({
    name,
    label: 'Example App',
    version: '0.1.0',
    image: 'ghcr.io/example-org/example-app:0.1.0',
    url: `http://workfort-app-${name}:8080`,
    container: `workfort-app-${name}`,
    state,
    detail: 'Up 2 minutes',
  });

  beforeEach(() => {
    calls = [];
    registered = [];
    routes = {
      [`GET ${DEFAULT_CATALOG_URL}`]: () => json(catalogOf([exampleApp()])),
      'GET /forts/local/api/admin/services': () => json({ services: [] }),
      'GET /forts/home/api/admin/services': () => json({ services: [] }),
    };
    stubFetch();
  });

  afterEach(() => {
    setAppLauncherBackend(null);
    dispose?.();
    dispose = undefined;
    stopPolling();
    document.body.innerHTML = '';
    savedSettings.clear();
    vi.unstubAllGlobals();
  });

  const mountAt = async (fort: string) => {
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose } = renderAtRoute(`/forts/${fort}/apps`, () => <AppStore />, root, '/apps/:app?'));
    await settle();
  };

  const openDetail = async () => {
    $('[data-catalog-app="example-app"] void-card-title a')!.click();
    await settle();
    click('[data-action="install"]');
    await settle();
  };

  it('goes through the steps for another server on a remote fort', async () => {
    const backend = backendMock();
    setAppLauncherBackend(backend);
    await mountAt('home');
    await openDetail();
    expect($('[data-action="install-local"]')).toBeNull();
    expect($('[data-action="browse"]')).toBeNull();
    expect($('[data-action="another-server"]')).toBeNull();
    expect($('[data-step]')?.textContent).toBe('Step 1 of 3');
    expect(backend.oidcContext).not.toHaveBeenCalled();
    expect(backend.list).not.toHaveBeenCalled();
  });

  it('TestInstallOIDCDefaultsEmbeddedConnectedFlowWorker: gives a local container the key address of its own network', async () => {
    const backend = backendMock();
    setAppLauncherBackend(backend);
    routes['GET /forts/local/api/services'] = () =>
      json({ fort: 'local', services: [], conflicts: [], oidc_audience: 'from-pylon', oidc_jwks_url: 'http://127.0.0.1:16180/.well-known/jwks.json' });
    routes['POST /forts/local/api/admin/services?wait=true'] = (_u, init) =>
      json({ id: 'svc_10ca', ...JSON.parse(init.body as string) }, 201);
    await mountAt('local');
    await openDetail();
    type('[data-bind="library"]', '/home/me/library');
    click('[data-action="install-local"]');
    await settle();
    const [, inputs] = backend.launch.mock.calls[0] as unknown as [unknown, { env: Record<string, string> }];
    expect(inputs.env.OIDC_JWKS_URL).toBe('http://pylon:18000/.well-known/jwks.json');
    expect(inputs.env.OIDC_AUDIENCE).toBe('workfort-local');
    expect(inputs.env.OIDC_JWKS_URL).not.toContain('127.0.0.1');
  });

  it('installs with one click: prefilled OIDC, masked generated secret, folder picker, Pylon registration', async () => {
    const backend = backendMock();
    setAppLauncherBackend(backend);
    routes['POST /forts/local/api/admin/services?wait=true'] = (_u, init) =>
      json({ id: 'svc_10ca', ...JSON.parse(init.body as string) }, 201);
    await mountAt('local');
    await openDetail();

    expect(backend.oidcContext).toHaveBeenCalledOnce();
    // Only the folder is asked for, without an error yet.
    expect($('[data-oidc]')).toBeNull();
    expect($('[data-env]')).toBeNull();
    expect($('.app-store-dialog void-field[error]')).toBeNull();
    $<HTMLButtonElement>('[data-action="advanced"]')!.click();
    flush();
    expect($('[data-action="advanced"]')!.getAttribute('aria-expanded')).toBe('true');
    expect($<HTMLElement & { value: string }>('[data-oidc="issuer"]')!.value).toBe('http://127.0.0.1:16180');
    expect($('[data-env="OIDC_JWKS_URL"]')).toBeNull();
    expect($<HTMLElement & { value: string }>('[data-oidc="jwksUrl"]')!.value).toBe('http://pylon:18000/.well-known/jwks.json');
    const secret = $<HTMLElement & { value: string }>('[data-env="MEDIA_SIGNING_KEY"]')!;
    expect(secret.getAttribute('type')).toBe('password');
    const first = secret.value;
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    click('[data-action="reveal"]');
    expect(secret.getAttribute('type')).toBe('text');
    click('[data-action="reveal"]');
    expect(secret.getAttribute('type')).toBe('password');
    click('[data-action="new-key"]');
    const key = secret.value;
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(key).not.toBe(first);
    expect($('[data-step]')).toBeNull();

    click('[data-action="install-local"]');
    await settle();
    expect($('[data-bind="library"]')!.closest('void-field')!.getAttribute('error')).toBe('Choose a folder');
    expect(backend.launch).not.toHaveBeenCalled();

    click('[data-browse="library"]');
    await settle();
    expect(backend.pickDirectory).toHaveBeenCalledOnce();
    expect($<HTMLElement & { value: string }>('[data-bind="library"]')!.value).toBe('/home/me/library');

    click('[data-action="install-local"]');
    await settle();
    expect(backend.launch).toHaveBeenCalledOnce();
    expect((backend.launch.mock.calls[0] as unknown[])[2]).toBe('workfort-official');
    const [app, inputs] = backend.launch.mock.calls[0] as unknown as [{ name: string }, { env: Record<string, string>; binds: Record<string, string> }];
    expect(app.name).toBe('example-app');
    expect(inputs.env.MEDIA_SIGNING_KEY).toBe(key);
    expect(inputs.env.OIDC_AUDIENCE).toBe('workfort-local');
    expect(inputs.binds.library).toBe('/home/me/library');

    const post = calls.find((c) => c.method === 'POST' && c.url === '/forts/local/api/admin/services?wait=true');
    expect(post?.body).toEqual({ name: 'example-app', label: 'Example App', url: 'http://workfort-app-example-app:8080' });
    expect(backend.list).toHaveBeenCalled();
  });

  it('keeps the signing key of an app that is installed already', async () => {
    const backend = backendMock([status('running')]);
    setAppLauncherBackend(backend);
    await mountAt('local');
    await openDetail();
    $<HTMLButtonElement>('[data-action="advanced"]')!.click();
    flush();
    const secret = $<HTMLElement & { value: string }>('[data-env="MEDIA_SIGNING_KEY"]')!;
    expect(secret.value).toBe('');
    expect(secret.getAttribute('placeholder')).toBe('Kept from the last install if left empty');
    type('[data-bind="library"]', '/srv/library');
    click('[data-action="install-local"]');
    await settle();
    const [, inputs] = backend.launch.mock.calls[0] as unknown as [unknown, { env: Record<string, string> }];
    expect(inputs.env.MEDIA_SIGNING_KEY).toBe('');
  });

  it('goes on to the steps for another server from the three-dot menu', async () => {
    setAppLauncherBackend(backendMock());
    await mountAt('local');
    await openDetail();
    choose('[data-action="another-server"]');
    await settle();
    expect($('[data-step]')?.textContent).toBe('Step 1 of 3');
    expect($('[data-action="browse"]')).toBeNull();
    expect($('[data-bind="library"]')!.closest('void-field')!.getAttribute('label')).toBe('Library folder on the server');

    // The addresses of this computer are asked for, with a note that doesn't keep anyone from going on.
    const value = (key: string) => $<HTMLElement & { value: string }>(`[data-oidc="${key}"]`)!.value;
    expect([...document.querySelectorAll('[data-oidc]')].map((e) => e.getAttribute('data-oidc'))).toEqual(['issuer', 'jwksUrl']);
    expect(value('issuer')).toBe('http://127.0.0.1:16180');
    expect(value('jwksUrl')).toBe('http://pylon:18000/.well-known/jwks.json');
    expect($('[data-step-text]')).toBeNull();
    expect($('[data-address-note]')?.textContent).toBe('These addresses only work on this computer. Enter addresses that the other server can reach.');
    click('[data-action="next"]');
    await settle();
    expect($('[data-step]')?.textContent).toBe('Step 1 of 3');
    expect($('[data-bind="library"]')!.closest('void-field')!.getAttribute('error')).toBe('Enter a folder');
    type('[data-bind="library"]', '/srv/library');
    click('[data-action="next"]');
    await settle();
    expect($('[data-step]')?.textContent).toBe('Step 2 of 3');
    click('[data-action="back"]');
    await settle();

    // The note goes once both can be reached; the fields stay.
    type('[data-oidc="issuer"]', 'https://id.example.com');
    expect($('[data-address-note]')?.textContent).toMatch(/^The JWKS URL only works on this computer\./);
    type('[data-oidc="jwksUrl"]', 'https://id.example.com/jwks');
    expect($('[data-address-note]')).toBeNull();
    expect(document.querySelectorAll('[data-oidc]')).toHaveLength(2);
  });

  it('shows an install failure in the dialog without registering', async () => {
    const backend = backendMock();
    backend.launch.mockRejectedValueOnce(new Error('this app is built for linux/amd64; your container engine runs linux/arm64'));
    setAppLauncherBackend(backend);
    await mountAt('local');
    await openDetail();
    type('[data-bind="library"]', '/srv/library');
    click('[data-action="install-local"]');
    await settle();
    expect($('[data-install-error]')?.textContent).toContain('linux/arm64');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('keeps at most Start or Stop and the three-dot menu inline for a local app, with Uninstall last', async () => {
    const states = ['running', 'starting', 'unhealthy', 'stopped', 'missing'] as const;
    setAppLauncherBackend(backendMock([status('running'), ...states.map((s) => status(s, s))]));
    routes['GET /forts/local/api/admin/services'] = () => json({ services: [localRecord] });
    await mountAt('local');
    const menu = { menu: ['Logs', 'void-dropdown-menu-separator', 'Uninstall'], destructive: ['Uninstall'] };
    expect(controls('[data-installed="svc_10ca"]')).toEqual({ inline: ['Stop', 'More actions for Example App'], ...menu });
    for (const s of states) {
      const main = s === 'stopped' || s === 'missing' ? 'Start' : 'Stop';
      const got = controls(`[data-local-app="${s}"]`);
      expect(got).toEqual({ inline: [main, expect.stringMatching(/^More actions for /)], ...menu });
    }
    // Without a container there are no logs to read.
    expect($<HTMLElement & { disabled: boolean }>('[data-local-app="missing"] [data-action="logs"]')!.disabled).toBe(true);
    expect($<HTMLElement & { disabled: boolean }>('[data-local-app="stopped"] [data-action="logs"]')!.disabled).toBe(false);
  });

  it('shows container status and Start/Stop/Logs/Uninstall on the Installed tab', async () => {
    const backend = backendMock([status('running'), status('stopped', 'orphan')]);
    setAppLauncherBackend(backend);
    routes['GET /forts/local/api/admin/services'] = () => json({ services: [localRecord] });
    routes['DELETE /forts/local/api/admin/services/svc_10ca'] = () => new Response(null, { status: 204 });
    await mountAt('local');

    const row = '[data-installed="svc_10ca"]';
    expect($(`${row} [data-local-state]`)?.textContent).toBe('Running');
    expect($(`${row} [data-action="start"]`)).toBeNull();
    expect($(`${row} [data-action="delete"]`)).toBeNull();
    expect($('[data-local-app="orphan"]')?.textContent).toContain('not registered');
    expect($('[data-local-app="orphan"] [data-local-state]')?.textContent).toBe('Stopped');

    click(`${row} [data-action="stop"]`);
    await settle();
    expect(backend.stop).toHaveBeenCalledWith('example-app');

    click('[data-local-app="orphan"] [data-action="start"]');
    await settle();
    expect(backend.start).toHaveBeenCalledWith('orphan');

    choose(`${row} [data-action="logs"]`);
    await settle();
    expect(backend.logs).toHaveBeenCalledWith('example-app', 500);
    expect($('[data-logs]')?.textContent).toContain('listening on :8080');

    choose(`${row} [data-action="uninstall"]`);
    expect(backend.uninstall).not.toHaveBeenCalled();
    $('[data-remove-data]')!.dispatchEvent(new CustomEvent('void-change', { detail: { checked: true } }));
    flush();
    click('[data-action="confirm-uninstall"]');
    await settle();
    expect(calls.some((c) => c.method === 'DELETE' && c.url === '/forts/local/api/admin/services/svc_10ca')).toBe(true);
    expect(backend.uninstall).toHaveBeenCalledWith('example-app', true);
  });

  it('warns about delisted containers by state, never about other services, and Uninstall works', async () => {
    const backend = backendMock([
      status('running'),
      status('running', 'up'),
      status('starting', 'begins'),
      status('stopped', 'off'),
      status('unhealthy', 'sick'),
      status('missing', 'gone'),
    ]);
    setAppLauncherBackend(backend);
    const up = { id: 'svc_up', name: 'up', url: 'http://workfort-app-up:8080', label: 'Up' };
    routes['GET /forts/local/api/admin/services'] = () => json({ services: [localRecord, up, record] });
    routes['DELETE /forts/local/api/admin/services/svc_up'] = () => new Response(null, { status: 204 });
    await mountAt('local');

    const note = (row: string) => $(`${row} [data-delisted-note]`)?.textContent;
    const running = 'No longer listed in the catalog. It is still running until you uninstall it.';
    const down = 'No longer listed in the catalog. Uninstall it if you no longer need it.';
    expect($('[data-installed="svc_up"] [data-delisted]')?.textContent).toBe('Delisted');
    expect(note('[data-installed="svc_up"]')).toBe(running);
    expect(note('[data-local-app="begins"]')).toBe(running);
    for (const name of ['off', 'sick', 'gone']) expect(note(`[data-local-app="${name}"]`)).toBe(down);
    expect($('[data-installed="svc_10ca"] [data-delisted]')).toBeNull();
    expect($('[data-installed="svc_0a1b"] [data-delisted]')).toBeNull();
    expect(backend.stop).not.toHaveBeenCalled();
    expect(backend.uninstall).not.toHaveBeenCalled();

    choose('[data-installed="svc_up"] [data-action="uninstall"]');
    click('[data-action="confirm-uninstall"]');
    await settle();
    expect(backend.uninstall).toHaveBeenCalledWith('up', false);
  });

  it('shows no delisted warning for containers when the catalog fails', async () => {
    setAppLauncherBackend(backendMock([status('running', 'up')]));
    routes[`GET ${DEFAULT_CATALOG_URL}`] = () => {
      throw new TypeError('Failed to fetch');
    };
    await mountAt('local');
    expect($('[data-local-app="up"]')).not.toBeNull();
    expect($('[data-delisted]')).toBeNull();
  });

  it('shows Phase A rows for apps that are not local containers', async () => {
    const backend = backendMock([]);
    setAppLauncherBackend(backend);
    routes['GET /forts/local/api/admin/services'] = () => json({ services: [record] });
    await mountAt('local');
    expect($('[data-installed="svc_0a1b"] [data-action="delete"]')).not.toBeNull();
    expect($('[data-installed="svc_0a1b"] [data-local-state]')).toBeNull();
  });
});

describe('App Store sources', () => {
  type Source = { id: string; name: string; url: string };
  const OFFICIAL: Source = { id: 'workfort-official', name: 'WorkFort Armory', url: 'https://apps.workfort.dev/catalog.json' };
  const COMPANY: Source = { id: 'src_1', name: 'Company', url: 'http://apps.lan/catalog.json' };
  const LIST = 'GET /forts/home/api/catalog-sources';
  const ADMIN = '/forts/home/api/admin/catalog-sources';
  const entry = (name: string) => ({ ...exampleApp(), id: name, name, label: name });
  let dispose: (() => void) | undefined;
  let history: ReturnType<typeof renderAtRoute>['history'];
  /** Whether Pylon lets this person change the sources. */
  let allowed: boolean;
  let sources: Source[];

  beforeEach(() => {
    calls = [];
    registered = [];
    allowed = true;
    sources = [OFFICIAL, COMPANY];
    routes = {
      [LIST]: () => json({ catalog_sources: sources }),
      [`GET ${OFFICIAL.url}`]: () => json(catalogOf([entry('flow'), entry('hive')])),
      [`GET ${COMPANY.url}`]: () => json(catalogOf([entry('payroll')])),
      'GET /forts/home/api/session': () => json({ authenticated: true, role: 'admin' }),
      [`GET ${ADMIN}`]: () => (allowed ? json({ catalog_sources: sources }) : json({ error: 'operator role required' }, 403)),
      'GET /forts/home/api/admin/services': () => json({ services: [] }),
    };
    stubFetch();
  });
  afterEach(() => {
    dispose?.();
    dispose = undefined;
    stopPolling();
    document.body.innerHTML = '';
    savedSettings.clear();
    vi.unstubAllGlobals();
  });

  const open = async (path = '/forts/home/apps') => {
    startPolling('home');
    await settle();
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose, history } = renderAtRoute(path, () => <AppStore />, root, '/apps/:app?'));
    await settle();
  };
  const names = () => [...document.querySelectorAll('[data-catalog-app]')].map((e) => e.getAttribute('data-catalog-app'));
  const text = (sel: string) => $(sel)?.textContent;
  const choose = async (id: string, value: string) => {
    $(`[data-source="${id}"] void-dropdown-menu-item[value="${value}"]`)!.dispatchEvent(new CustomEvent('void-select', { detail: { value } }));
    flush();
    await settle();
  };
  const SOURCE = '[data-view="app"] [data-info="source"] > span';
  const fieldError = (name: string) => $(`[data-source-field="${name}"]`)!.closest('void-field')!.getAttribute('error') ?? '';
  const writes = () => calls.filter((c) => c.method !== 'GET');

  it('lets change the sources exactly when Pylon does, whatever the role of the session', async () => {
    for (const role of ['super_admin', 'admin', 'user']) {
      routes['GET /forts/home/api/session'] = () => json({ authenticated: true, role });
      await open('/forts/home/apps?sources=');
      expect([...document.querySelectorAll('[data-view-link]')].map((a) => a.getAttribute('data-view-link')), role).toEqual(['catalog', 'installed', 'hosted', 'sources']);
      expect(text('h1'), role).toBe('Sources');
      expect(text('void-page-head p')).toBe('Where this Fort gets its apps. Only Fort admins can change this.');
      expect($('[data-action="add-custom"]')).toBeNull();
      expect($('[data-action="add-source"]'), role).not.toBeNull();
      expect(document.querySelectorAll('[data-action="source-menu"]'), role).toHaveLength(2);
      dispose!();
      stopPolling();
      document.body.innerHTML = '';
    }
    routes['GET /forts/home/api/session'] = () => json({ authenticated: true, role: 'super_admin' });
    const refusals: [string, () => Response][] = [
      ['401', () => json({ error: 'sign in' }, 401)],
      ['403', () => json({ error: 'super_admin role required' }, 403)],
      ['404', () => json({}, 404)],
      ['500', () => json({}, 500)],
      ['unreachable', () => { throw new TypeError('Failed to fetch'); }],
      ['not Pylon', () => new Response('<!doctype html>')],
    ];
    for (const [name, answer] of refusals) {
      routes[`GET ${ADMIN}`] = answer;
      await open('/forts/home/apps?sources=');
      expect($('[data-view-link="sources"]'), name).toBeNull();
      expect($('[data-view="sources"]'), name).toBeNull();
      expect($('[data-action="add-source"], [data-action="source-menu"]'), name).toBeNull();
      expect($('[data-view-link="catalog"]')!.getAttribute('aria-current'), name).toBe('page');
      expect(names(), name).toEqual(['flow', 'hive', 'payroll']);
      dispose!();
      stopPolling();
      document.body.innerHTML = '';
    }
  });

  it('asks Pylon again for another fort and when the sources load again', async () => {
    routes['GET /forts/lab/api/catalog-sources'] = () => json({ catalog_sources: [COMPANY] });
    routes['GET /forts/lab/api/admin/services'] = () => json({ services: [] });
    let answer!: (r: Response) => void;
    routes['GET /forts/lab/api/admin/catalog-sources'] = () => new Promise<Response>((r) => { answer = r; });
    await open('/forts/home/apps?sources=');
    expect($('[data-action="add-source"]')).not.toBeNull();
    history.set({ value: '/forts/lab/apps?sources=' });
    flush();
    await settle();
    // Nothing of the last fort's permission stays while this one hasn't answered.
    expect($('[data-action="add-source"], [data-action="source-menu"]')).toBeNull();
    answer(json({ catalog_sources: [COMPANY] }));
    await settle();
    expect($('[data-action="add-source"]')).not.toBeNull();

    history.set({ value: '/forts/home/apps?sources=' });
    flush();
    await settle();
    routes[`DELETE ${ADMIN}/src_1`] = () => {
      allowed = false;
      return new Response(null, { status: 204 });
    };
    await choose('src_1', 'remove');
    click('[data-action="confirm-remove-source"]');
    await settle();
    expect($('[data-action="add-source"], [data-action="source-menu"]')).toBeNull();
  });

  it('lists each source with its address and number of apps, and Catalog has the apps of all', async () => {
    await open('/forts/home/apps?sources=');
    const rows = [...document.querySelectorAll('[data-source]')];
    expect(rows.map((r) => [r.querySelector('strong')!.textContent, r.querySelector('.app-sources__url')!.textContent, r.querySelector('[data-source-count]')!.textContent])).toEqual([
      ['WorkFort Armory', OFFICIAL.url, '2 apps'],
      ['Company', COMPANY.url, '1 app'],
    ]);
    expect(names()).toEqual(['flow', 'hive', 'payroll']);
    expect(calls.some((c) => c.url === DEFAULT_CATALOG_URL)).toBe(false);
    $('[data-view-link="catalog"]')!.click();
    await settle();
    expect(history.get()).toBe('/forts/home/apps');
    $('[data-catalog-app="payroll"] void-card-title a')!.click();
    await settle();
    expect(history.get()).toBe('/forts/home/apps/payroll');
    expect(text(SOURCE)).toBe('Company');
  });

  it('adds a source', async () => {
    routes[`POST ${ADMIN}`] = (_u, init) => {
      const added = { id: 'src_2', ...JSON.parse(init.body as string) };
      sources = [...sources, added];
      return json(added, 201);
    };
    routes['GET https://new.example/catalog.json'] = () => json(catalogOf([entry('wiki')]));
    await open('/forts/home/apps?sources=');
    click('[data-action="add-source"]');
    expect(text('[data-source-dialog] void-dialog-title')).toBe('Add source');
    click('[data-action="save-source"]');
    expect([fieldError('name'), fieldError('url')]).toEqual(['Required', 'Required']);
    type('[data-source-field="name"]', '  New ');
    for (const bad of ['ftp://new.example/x', 'new.example', 'javascript:alert(1)', 'https://user:pw@new.example/c.json']) {
      type('[data-source-field="url"]', bad);
      click('[data-action="save-source"]');
      expect(fieldError('url'), bad).toMatch(/^Use an/);
    }
    expect(writes()).toEqual([]);
    type('[data-source-field="url"]', ' https://new.example/catalog.json');
    expect(fieldError('url')).toBe('');
    click('[data-action="save-source"]');
    await settle();
    expect(writes()).toEqual([{ url: ADMIN, method: 'POST', body: { name: 'New', url: 'https://new.example/catalog.json' } }]);
    expect($('[data-source-dialog]')).toBeNull();
    expect(text('[data-source="src_2"] [data-source-count]')).toBe('1 app');
    expect(names()).toContain('wiki');
  });

  it('warns about http:// without refusing it, and keeps the window open when the fort refuses', async () => {
    routes[`POST ${ADMIN}`] = () => json({ error: 'that address is taken' }, 409);
    await open('/forts/home/apps?sources=');
    click('[data-action="add-source"]');
    type('[data-source-field="name"]', 'Lab');
    type('[data-source-field="url"]', 'https://lab.lan/c.json');
    expect($('[data-source-unencrypted]')).toBeNull();
    type('[data-source-field="url"]', 'http://lab.lan/c.json');
    expect(text('[data-source-unencrypted]')).toBe(
      'This address is not encrypted. Someone on the network could change the apps you get. Use it only on a network you trust.',
    );
    click('[data-action="save-source"]');
    await settle();
    expect(writes()[0]!.body).toEqual({ name: 'Lab', url: 'http://lab.lan/c.json' });
    expect(fieldError('url')).toBe('that address is taken');
    routes[`POST ${ADMIN}`] = () => json({ error: 'operator role required' }, 403);
    click('[data-action="save-source"]');
    await settle();
    expect(text('[data-source-refused]')).toContain('operator role required');
  });

  it('edits only what changed', async () => {
    routes[`PATCH ${ADMIN}/src_1`] = (_u, init) => {
      sources = sources.map((s) => (s.id === 'src_1' ? { ...s, ...JSON.parse(init.body as string) } : s));
      return json(sources[1]);
    };
    await open('/forts/home/apps?sources=');
    await choose('src_1', 'edit');
    expect(text('[data-source-dialog] void-dialog-title')).toBe('Edit source');
    expect(text('[data-action="save-source"]')).toBe('Save');
    expect($<HTMLElement & { value: string }>('[data-source-field="url"]')!.value).toBe(COMPANY.url);
    expect($('[data-source-unencrypted]')).not.toBeNull();
    type('[data-source-field="name"]', 'Head office');
    click('[data-action="save-source"]');
    await settle();
    expect(writes()).toEqual([{ url: `${ADMIN}/src_1`, method: 'PATCH', body: { name: 'Head office' } }]);
    expect(text('[data-source="src_1"] strong')).toBe('Head office');
  });

  it('refreshes one source and removes another after a question, down to none', async () => {
    for (const id of ['src_1', 'workfort-official']) {
      routes[`DELETE ${ADMIN}/${id}`] = () => {
        sources = sources.filter((s) => s.id !== id);
        return new Response(null, { status: 204 });
      };
    }
    await open('/forts/home/apps?sources=');
    routes[`GET ${COMPANY.url}`] = () => json(catalogOf([entry('payroll'), entry('desk')]));
    calls = [];
    await choose('src_1', 'refresh');
    expect(calls.map((c) => c.url)).toEqual([COMPANY.url]);
    expect(text('[data-source="src_1"] [data-source-count]')).toBe('2 apps');

    await choose('src_1', 'remove');
    expect(text('[data-remove-source-dialog] void-dialog-title')).toBe('Remove Company?');
    expect(writes()).toEqual([]);
    click('[data-action="confirm-remove-source"]');
    await settle();
    expect($('[data-source="src_1"]')).toBeNull();
    expect(names()).toEqual(['flow', 'hive']);

    calls = [];
    await choose('workfort-official', 'remove');
    click('[data-action="confirm-remove-source"]');
    await settle();
    expect($('[data-sources-empty]')).not.toBeNull();
    // Empty stays empty: no default comes back.
    expect($('[data-no-sources]')).not.toBeNull();
    expect(names()).toEqual([]);
    expect(calls.some((c) => c.url.startsWith('http'))).toBe(false);
  });

  it('keeps the apps of the other sources when one fails, and links those who may change them to Sources', async () => {
    routes[`GET ${COMPANY.url}`] = () => json({}, 503);
    await open();
    expect(names()).toEqual(['flow', 'hive']);
    expect(text('[data-catalog-error] void-alert-title')).toBe('Could not load Company');
    const buttons = () => [...document.querySelectorAll('[data-catalog-error] void-button')].map((b) => [b.textContent, b.getAttribute('variant')]);
    expect(buttons()).toEqual([['Retry', 'outline'], ['Sources', 'outline']]);
    click('[data-catalog-error] [data-action="open-sources"]');
    await settle();
    expect(history.get()).toBe('/forts/home/apps?sources=');
    expect(text('[data-source="src_1"] [data-source-failed]')).toBe('Could not load');

    dispose!();
    stopPolling();
    document.body.innerHTML = '';
    allowed = false;
    await open();
    expect(buttons()).toEqual([['Retry', 'outline']]);
  });

  it('never replaces a list that cannot be read, but a Pylon without one has the default', async () => {
    routes[LIST] = () => json({ error: 'database is locked' }, 500);
    await open();
    expect(text('[data-sources-error]')).toContain('database is locked');
    expect(names()).toEqual([]);
    expect(calls.some((c) => c.url.startsWith('http'))).toBe(false);

    routes[`GET ${DEFAULT_CATALOG_URL}`] = () => json(catalogOf([entry('nexus')]));
    delete routes[LIST]; // 404
    click('[data-action="sources-retry"]');
    await settle();
    expect(names()).toEqual(['nexus']);
    expect($('[data-view-link="sources"]')).toBeNull();
  });

  it('shows another fort its own sources, also when it has none', async () => {
    routes['GET /forts/lab/api/catalog-sources'] = () => json({});
    routes['GET /forts/lab/api/admin/services'] = () => json({ services: [] });
    await open();
    expect(names()).toHaveLength(3);
    history.set({ value: '/forts/lab/apps' });
    flush();
    await settle();
    expect(names()).toEqual([]);
    expect($('[data-no-sources]')).not.toBeNull();
  });

  it('keeps an app of two sources apart, and opens the one a link names', async () => {
    routes[`GET ${COMPANY.url}`] = () => json(catalogOf([entry('flow')]));
    routes['GET /forts/home/api/admin/services'] = () => json({ services: [{ id: 'svc_1', name: 'flow', url: 'http://flow', label: 'flow' }] });
    savedSettings.setItem('workfort:app-store:installs:home', JSON.stringify([{ service: 'svc_1', catalog: COMPANY.url, id: 'flow', name: 'flow' }]));
    await open('/forts/home/apps?install=flow&source=src_1');
    expect(names()).toEqual(['flow', 'hive', 'flow']);
    const cards = [...document.querySelectorAll('[data-catalog-app="flow"]')];
    expect(cards.map((c) => !!c.querySelector('[data-app-installed]'))).toEqual([false, true]);
    expect(cards.map((c) => c.querySelector('a')!.getAttribute('href'))).toEqual(['/forts/home/apps/flow', '/forts/home/apps/flow?source=src_1']);
    expect(history.get()).toBe('/forts/home/apps/flow?source=src_1');
    expect(text(SOURCE)).toBe('Company');
    expect($('[data-view="app"] [data-app-installed]')).not.toBeNull();

    // The address without a source is the first one's app.
    history.set({ value: '/forts/home/apps/flow' });
    flush();
    await settle();
    expect(text(SOURCE)).toBe('WorkFort Armory');
    expect($('[data-view="app"] [data-app-installed]')).toBeNull();
  });

  it('says on an app page that a source failed, unless the app is there', async () => {
    routes[`GET ${COMPANY.url}`] = () => json({}, 503);
    await open('/forts/home/apps/payroll');
    expect(text('[data-view="app"] [data-catalog-error]')).toContain('Could not load Company');
    expect($('[data-app-unknown]')).toBeNull();
    history.set({ value: '/forts/home/apps/flow' });
    flush();
    await settle();
    expect(text(SOURCE)).toBe('WorkFort Armory');
    expect($('[data-view="app"] [data-catalog-error]')).toBeNull();
  });
});

describe('App Store deep links', () => {
  let dispose: () => void;
  let history: ReturnType<typeof renderAtRoute>['history'];

  beforeEach(() => {
    calls = [];
    registered = [];
    routes = {
      [`GET ${DEFAULT_CATALOG_URL}`]: () =>
        json(catalogOf([exampleApp(), { ...exampleApp(), id: 'beacon-id', name: 'beacon', label: 'Beacon', category: 'operations', tagline: 'Pings' }])),
      'GET /forts/home/api/admin/services': () => json({ services: [record] }),
    };
    stubFetch();
  });

  afterEach(() => {
    dispose?.();
    stopPolling();
    document.body.innerHTML = '';
    savedSettings.clear();
    vi.unstubAllGlobals();
  });

  const mountAt = async (path: string) => {
    const root = document.createElement('div');
    document.body.append(root);
    ({ dispose, history } = renderAtRoute(path, () => <AppStore />, root, '/apps/:app?'));
    await settle();
  };
  const dialog = () => document.querySelector<HTMLElement & { open: boolean }>('.app-store-dialog');

  const page = () => $('[data-view="app"]');
  const text = (sel: string) => $(sel)?.textContent;
  /** The catalog's Beacon entry, with `over`. */
  const beacon = (over: Record<string, unknown>) => {
    routes[`GET ${DEFAULT_CATALOG_URL}`] = () =>
      json(catalogOf([exampleApp(), { ...exampleApp(), id: 'beacon-id', name: 'beacon', label: 'Beacon', ...over }]));
  };

  it('goes on to the app page for ?install=<id or name>', async () => {
    for (const id of ['beacon-id', 'beacon']) {
      await mountAt(`/forts/home/apps?install=${id}&q=pi`);
      expect(history.get()).toBe('/forts/home/apps/beacon-id');
      expect(text('[data-view="app"] h1')).toBe('Beacon');
      expect(dialog()).toBeNull();
      dispose();
    }
    await mountAt('/forts/home/apps');
  });

  it('opens an app from its card, and All apps goes back to the catalog', async () => {
    await mountAt('/forts/home/apps');
    $('[data-catalog-app="beacon"] void-card-title a')!.click();
    await settle();
    expect(history.get()).toBe('/forts/home/apps/beacon-id');
    expect($('[data-view="catalog"]')!.hidden).toBe(true);
    expect($('void-page-head')).toBeNull();
    expect($('[data-view-link="catalog"]')!.getAttribute('aria-current')).toBe('page');
    expect(text('[data-action="all-apps"]')).toBe('All apps');
    $('[data-action="all-apps"]')!.click();
    await settle();
    expect(history.get()).toBe('/forts/home/apps');
    expect(page()).toBeNull();
    expect($('[data-view="catalog"]')!.hidden).toBe(false);
  });

  it('opens the page of an app whose ID needs escaping', async () => {
    beacon({ id: 'org.example/beacon 1' });
    await mountAt('/forts/home/apps');
    $('[data-catalog-app="beacon"] void-card-title a')!.click();
    await settle();
    expect(history.get()).toBe('/forts/home/apps/org.example%2Fbeacon%201');
    expect(text('[data-view="app"] h1')).toBe('Beacon');
  });

  it('shows the details, with Code for the repository, and Image and Platforms only in the setup window', async () => {
    beacon({ version: 'v1.2.3', tags: ['agents'], repo_url: 'https://git.example.org/beacon', docs_url: 'https://docs.example.org' });
    await mountAt('/forts/home/apps/beacon-id');
    const rows = [...document.querySelectorAll('[data-app-info] void-row')].map((d) => [
      d.querySelector('void-row-text')!.textContent,
      [...d.querySelectorAll('a, [data-app-tag]')].map((e) => e.textContent).join(' ') || d.lastElementChild!.textContent,
    ]);
    expect(rows).toEqual([
      ['Security check', 'Not checked yet'],
      ['Source', 'WorkFort'],
      ['Version', '1.2.3'],
      ['Made by', 'Example Org'],
      ['License', 'Apache-2.0'],
      ['Links', 'Code Documentation'],
      ['Tags', 'productivity agents'],
    ]);
    expect($('[data-info="links"] a')!.getAttribute('href')).toBe('https://git.example.org/beacon');
    expect(page()!.textContent).not.toMatch(/Image|Platforms|ghcr\.io|linux\//);
    expect(page()!.textContent).not.toContain('\u2014');

    click('[data-action="install"]');
    expect(dialog()!.open).toBe(true);
    expect($('[data-app-image]')).toBeNull();
    $<HTMLButtonElement>('[data-action="advanced"]')!.click();
    flush();
    expect(text('.app-install__title')).toContain('Version 1.2.3 by Example Org');
    expect(text('[data-app-image]')).toBe('Imageghcr.io/example-org/example-app:0.1.0Platformslinux/amd64, linux/arm64Storagedata');
    expect(dialog()!.textContent).not.toContain('\u2014');
    dialog()!.dispatchEvent(new CustomEvent('void-close', { detail: {} }));
    await settle();
    expect(dialog()).toBeNull();
    expect(history.get()).toBe('/forts/home/apps/beacon-id');
  });

  it('shows only the app on its page, whatever section the link also names', async () => {
    await mountAt('/forts/home/apps/beacon-id?installed=');
    expect([...document.querySelectorAll<HTMLElement>('[data-view]')].filter((v) => !v.hidden).map((v) => v.dataset.view)).toEqual(['app']);
  });

  it('leaves out Links for an app without any', async () => {
    await mountAt('/forts/home/apps/beacon-id');
    expect($('[data-info="links"]')).toBeNull();
  });

  it('closes the setup window when the page is left', async () => {
    await mountAt('/forts/home/apps/beacon-id');
    click('[data-action="install"]');
    history.set({ value: '/forts/home/apps/example-app' });
    await settle();
    expect(text('[data-view="app"] h1')).toBe('Example App');
    expect(dialog()).toBeNull();
  });

  it('says Upgrade required above About, and Install does nothing', async () => {
    beacon({ min_voidable_ui: '99.0.0' });
    SHELL_LIBRARIES['@voidable/ui'] = '0.82.1';
    await mountAt('/forts/home/apps/beacon-id');
    delete SHELL_LIBRARIES['@voidable/ui'];
    const alert = $('[data-compat-issue]')!;
    expect(alert.textContent).toContain('Upgrade required');
    expect(alert.nextElementSibling).toBe($('[data-app-about]'));
    expect($<HTMLElement & { disabled: boolean }>('[data-action="install"]')!.disabled).toBe(true);
  });

  it('marks an installed app and offers Reinstall', async () => {
    beacon({ name: 'notes' });
    await mountAt('/forts/home/apps/beacon-id');
    expect(text('[data-view="app"] void-state[color="success"]')).toBe('Installed');
    expect(text('[data-action="install"]')).toBe('Reinstall');
  });

  it('lists the slash commands an app provides', async () => {
    beacon({ commands: [{ name: 'ping', description: 'Ping a host', usage: '/ping <host>' }, { name: 'uptime', description: 'Show uptime' }] });
    await mountAt('/forts/home/apps/beacon-id');
    expect(text('[data-app-commands] h2')).toBe('Slash commands');
    const rows = [...document.querySelectorAll<HTMLElement>('[data-app-command]')];
    expect(rows.map((r) => [r.textContent, r.title])).toEqual([['/pingPing a host', '/ping <host>'], ['/uptimeShow uptime', '/uptime']]);
  });

  it('shows no commands section for an app without commands', async () => {
    await mountAt('/forts/home/apps/beacon-id');
    expect($('[data-app-about]')).not.toBeNull();
    expect($('[data-app-commands]')).toBeNull();
  });

  it('ignores an unknown ?install= id, and says so on the page of an unknown app', async () => {
    await mountAt('/forts/home/apps?install=nope');
    expect(page()).toBeNull();
    expect(document.querySelectorAll('[data-catalog-app]')).toHaveLength(2);
    dispose();
    await mountAt('/forts/home/apps/nope');
    expect($('[data-app-unknown]')).not.toBeNull();
    expect($('[data-action="all-apps"]')).not.toBeNull();
  });

  it('offers Retry on an app page when the catalog fails', async () => {
    const ok = routes[`GET ${DEFAULT_CATALOG_URL}`]!;
    routes[`GET ${DEFAULT_CATALOG_URL}`] = () => { throw new TypeError('Failed to fetch'); };
    await mountAt('/forts/home/apps/beacon-id');
    expect($('[data-app-unknown]')).toBeNull();
    routes[`GET ${DEFAULT_CATALOG_URL}`] = ok;
    click('[data-view="app"] [data-action="catalog-retry"]');
    await settle();
    expect(text('[data-view="app"] h1')).toBe('Beacon');
  });

  it('pre-fills the search from ?q=', async () => {
    await mountAt('/forts/home/apps?q=Pings');
    expect($<HTMLElement & { value: string }>('[data-catalog-search]')!.value).toBe('Pings');
    expect([...document.querySelectorAll('[data-catalog-app]')].map((e) => e.getAttribute('data-catalog-app'))).toEqual(['beacon']);
  });

  it('follows a deep-link navigation while mounted', async () => {
    await mountAt('/forts/home/apps');
    expect(page()).toBeNull();
    history.set({ value: '/forts/home/apps?install=example-app' });
    flush();
    await settle();
    expect(history.get()).toBe('/forts/home/apps/example-app');
    expect(text('[data-view="app"] h1')).toBe('Example App');
  });
});
