import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import App, { isRestorableSubRoute } from './app';
import { LAST_LOCATION_STORAGE_KEY, resetLastLocationForTests } from './lib/last-location';
import { restoreTarget } from './components/fort-picker';

class FakeSocket extends EventTarget {
  static OPEN = 1;
  readyState = 0;
  close() {}
  send() {}
}

function stubApi(forts: Array<{ name: string; local: boolean }>) {
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/forts') return Promise.resolve(Response.json(forts));
      return Promise.resolve(new Response('{}', { status: 404 }));
    }),
  );
}

describe('App routing', () => {
  let dispose: (() => void) | undefined;

  const start = (path: string) => {
    window.history.replaceState(null, '', path);
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <App />, root);
  };

  afterEach(() => {
    window.localStorage.clear();
    resetLastLocationForTests();
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  it('lists the forts and opens the one picked', async () => {
    stubApi([
      { name: 'alpha', local: true },
      { name: 'beta', local: false },
    ]);
    start('/');
    await vi.waitFor(() => expect(document.querySelectorAll('void-list-item')).toHaveLength(2));
    const items = [...document.querySelectorAll('void-list-item')];
    expect(items.map((el) => el.textContent)).toEqual(['alpha', 'beta']);

    items[1].dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
    await vi.waitFor(() => expect(window.location.pathname).toBe('/forts/beta'));
    await vi.waitFor(() => expect(document.querySelector('.fort-picker')).toBeNull());
    // The fort shell mounts: no session, so it asks to sign in.
    await vi.waitFor(() => expect(document.querySelector('[data-action="retry-methods"], [data-action="browser-sign-in"], form void-input')).not.toBeNull());
  });

  it('goes straight to the only fort', async () => {
    stubApi([{ name: 'solo', local: true }]);
    start('/');
    await vi.waitFor(() => expect(window.location.pathname).toBe('/forts/solo'));
    expect(document.querySelector('.fort-picker')).toBeNull();
  });
  const save = (value: object) => {
    window.localStorage.setItem(LAST_LOCATION_STORAGE_KEY, JSON.stringify(value));
    resetLastLocationForTests();
  };

  it('restores the last fort and its shallow location from /', async () => {
    stubApi([
      { name: 'alpha', local: true },
      { name: 'beta', local: false },
    ]);
    save({ version: 1, lastFort: 'beta', perFort: { beta: '/chat?channel=scope' } });
    start('/');
    await vi.waitFor(() => expect(window.location.pathname).toBe('/forts/beta/chat'));
    expect(window.location.search).toBe('?channel=scope');
    expect(document.querySelector('.fort-picker')).toBeNull();
  });

  it('shows the picker when the saved fort is gone', async () => {
    stubApi([
      { name: 'alpha', local: true },
      { name: 'beta', local: false },
    ]);
    save({ version: 1, lastFort: 'gone', perFort: { gone: '/hive' } });
    start('/');
    await vi.waitFor(() => expect(document.querySelectorAll('void-list-item')).toHaveLength(2));
    expect(window.location.pathname).toBe('/');
  });

  it('honors an explicit URL over the saved location', async () => {
    stubApi([{ name: 'alpha', local: true }]);
    save({ version: 1, lastFort: 'alpha', perFort: { alpha: '/hive' } });
    start('/forts/alpha/flow');
    await new Promise((r) => setTimeout(r, 20));
    expect(window.location.pathname).toBe('/forts/alpha/flow');
  });
});

describe('startup restore helpers', () => {
  afterEach(() => {
    window.localStorage.clear();
    resetLastLocationForTests();
    delete window.WorkFortAndroid;
  });

  it('only restores sub-routes that still open something', () => {
    const routes = ['/chat', '/hive'];
    expect(isRestorableSubRoute('/chat?channel=ops', routes)).toBe(true);
    expect(isRestorableSubRoute('/hive/agents', routes)).toBe(true);
    expect(isRestorableSubRoute('/status', routes)).toBe(true);
    expect(isRestorableSubRoute('/apps', routes)).toBe(true);
    expect(isRestorableSubRoute('/storage', routes)).toBe(true);
    expect(isRestorableSubRoute('/access/service/combine', routes)).toBe(true);
    expect(isRestorableSubRoute('/access/bundles?name=reader', routes)).toBe(true);
    expect(isRestorableSubRoute('/access/other', routes)).toBe(false);
    expect(isRestorableSubRoute('/projects/new', routes)).toBe(true);
    expect(isRestorableSubRoute('/projects/other', routes)).toBe(false);
    expect(isRestorableSubRoute('/nexus#/vms', routes)).toBe(false);
    expect(isRestorableSubRoute('/', routes)).toBe(false);
    expect(isRestorableSubRoute('/arcade?q=dash', routes, true)).toBe(true);
    expect(isRestorableSubRoute('/arcade', routes, false)).toBe(false);
  });

  it('lets a pending notification route win over the saved sub-route', () => {
    window.localStorage.setItem(
      LAST_LOCATION_STORAGE_KEY,
      JSON.stringify({ version: 1, lastFort: 'home', perFort: { home: '/hive' } }),
    );
    resetLastLocationForTests();
    expect(restoreTarget(['home'])).toBe('/forts/home/hive');
    window.WorkFortAndroid = {
      consumePendingRoute: () => '/chat?channel=ops&seq=3',
    } as unknown as typeof window.WorkFortAndroid;
    expect(restoreTarget(['home'])).toBe('/forts/home');
    expect(restoreTarget(['other'])).toBeNull();
  });
});
