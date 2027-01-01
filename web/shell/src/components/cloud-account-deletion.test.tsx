import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flush, type Component } from 'solid-js';
import { render } from '@solidjs/web';
import App from '../app';
import * as mobile from '../lib/mobile';
import { resetLastLocationForTests } from '../lib/last-location';
import { CloudAccountDeletionLink } from './cloud-account-deletion';
import { SLOW_AFTER_MS } from './loading-view';
import SettingsDialog from './settings-dialog';
import SetupForm from './setup-form';
import { enterNative, leaveNative } from '../lib/native.fixture';

vi.mock('../lib/host', async (original) => (await import('../lib/native.fixture')).hostWithNative(original));

// Written out: the test must notice when the constant changes.
const URL = 'https://workfort.app/account/delete';

class FakeSocket extends EventTarget {
  static OPEN = 1;
  readyState = 0;
  close() {}
  send() {}
}

describe('Delete WorkFort Cloud account', () => {
  let dispose: (() => void) | undefined;

  const mount = (View: Component) => {
    const root = document.createElement('div');
    document.body.append(root);
    dispose = render(() => <View />, root);
  };
  const link = () => document.querySelector<HTMLAnchorElement>('a[data-cloud-account-deletion]');
  const expectLink = () => {
    const a = link()!;
    expect(a.textContent).toBe('Delete WorkFort Cloud account');
    expect(a.getAttribute('href')).toBe(URL);
    expect(a.target).toBe('_blank');
    expect(a.rel).toBe('noopener noreferrer');
  };
  const click = () => {
    const event = new MouseEvent('click', { bubbles: true, composed: true, cancelable: true });
    link()!.dispatchEvent(event);
    return event;
  };
  const tab = () => (document.querySelector('.settings-tabs > void-tabs') as HTMLElement & { value: string } | null)?.value;
  /** Opens Settings from the menu; again when the page in front of the fort was just replaced by the next one. */
  const openFromMenu = (item: 'settings' | 'about') =>
    vi.waitFor(() => {
      if (!tab()) {
        document.querySelector(`void-dropdown-menu-item[value="${item}"]`)!
          .dispatchEvent(new CustomEvent('void-select', { bubbles: true }));
      }
      expect(tab()).toBe(item === 'about' ? 'about' : 'general');
    });
  const openApp = (path: string, api: (url: string) => Promise<Response>) => {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => api(String(input))));
    window.history.replaceState(null, '', path);
    mount(App);
  };

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    document.body.innerHTML = '';
    window.localStorage.clear();
    resetLastLocationForTests();
    window.history.replaceState(null, '', '/');
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const forts = (...names: string[]) => Response.json(names.map((name) => ({ name, local: true })));
  const pages: [string, string, (url: string) => Promise<Response>, string][] = [
    ['the sign-in page', '/forts/home', (url) =>
      Promise.resolve(
        url === '/api/forts' ? forts('home')
          : url.endsWith('/api/services') ? Response.json({ fort: 'home', services: [], conflicts: [] })
            : Response.json({ authenticated: false }),
      ), 'h1'],
    ['the sign-in page of a fort that is down', '/forts/down', () =>
      Promise.reject(new TypeError('Failed to fetch')), '[data-action="retry-methods"]'],
    ['the loading page of a fort', '/forts/hangs', (url) =>
      url === '/api/forts' ? Promise.resolve(forts('hangs')) : new Promise(() => {}), '.fort-loading'],
    ['the list of forts', '/', (url) =>
      Promise.resolve(url === '/api/forts' ? forts('a', 'b') : new Response('{}', { status: 404 })), 'void-list-item'],
    ['the picker without a fort', '/', (url) =>
      Promise.resolve(url === '/api/forts' ? forts() : new Response('{}', { status: 404 })), '.fort-picker__message'],
    ['the picker when the list of forts fails', '/', () =>
      Promise.reject(new TypeError('Failed to fetch')), '.fort-picker__message'],
  ];

  describe.each(pages)('on %s', (_, path, api, there) => {
    beforeEach(async () => {
      openApp(path, api);
      await vi.waitFor(() => expect(document.querySelector(there)).not.toBeNull());
    });

    it('is not on the page itself', () => {
      expect(link()).toBeNull();
      expect(document.body.textContent).not.toContain('Delete');
    });

    it('is behind Menu > Settings…', async () => {
      expect(document.querySelectorAll('void-button[aria-label="Menu"]')).toHaveLength(1);
      expect([...document.querySelectorAll('void-dropdown-menu-item')].map((el) => el.textContent)).toEqual(['Settings…', 'About…']);
      await openFromMenu('settings');
      expectLink();
      expect(link()!.closest('void-tabs-content')!.getAttribute('value')).toBe('general');
      document.querySelector('void-dialog.settings')!.dispatchEvent(new CustomEvent('void-close'));
      await vi.waitFor(() => expect(link()).toBeNull());
      await vi.waitFor(() => expect(document.querySelector(there)).not.toBeNull());
    });

    it('has About… in the menu too', async () => {
      await openFromMenu('about');
    });
  });

  it('stays away when a fort takes long to answer', async () => {
    vi.useFakeTimers();
    openApp('/forts/hangs', (url) =>
      url === '/api/forts' ? Promise.resolve(Response.json([{ name: 'hangs', local: false }])) : new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(document.querySelector('.fort-loading .loading-view__text')!.textContent).toBe('Loading hangs…');
    expect(link()).toBeNull();
    await vi.advanceTimersByTimeAsync(SLOW_AFTER_MS);
    expect(document.querySelector('.fort-loading')).not.toBeNull();
    expect(link()).toBeNull();
  });

  it('the picker shows what changed in Settings once that closes', async () => {
    let names = ['a', 'b'];
    openApp('/', (url) =>
      Promise.resolve(url === '/api/forts' ? forts(...names) : new Response('{}', { status: 404 })));
    const listed = () => [...document.querySelectorAll('void-list-item')].map((el) => el.textContent);
    await vi.waitFor(() => expect(listed()).toEqual(['a', 'b']));
    await openFromMenu('settings');
    names = ['b', 'c'];
    document.querySelector('void-dialog.settings')!.dispatchEvent(new CustomEvent('void-close'));
    await vi.waitFor(() => expect(listed()).toEqual(['b', 'c']));
  });

  describe('is reachable', () => {
    it('in Settings, apart from forts, plans and store subscriptions', () => {
      mount(() => <SettingsDialog open onClose={() => {}} />);
      expectLink();
      const row = link()!.closest('void-row')!;
      expect(row.closest('void-tabs-content')!.getAttribute('value')).toBe('general');
      expect(row.textContent).toContain('Deleting a Fort, hibernating it and its prepaid plan are separate from this.');
      expect(row.textContent).toContain('Cancel a subscription bought in an app store in that store.');
    });
  });

  it('ignores addresses that a fort supplies', async () => {
    const evil = 'https://evil.example/account/delete';
    openApp('/forts/home', (url) =>
      Promise.resolve(
        url.endsWith('/api/services')
          ? Response.json({ fort: 'home', services: [], conflicts: [], passport_url: evil, account_deletion_url: evil })
          : Response.json({ authenticated: false, account_deletion_url: evil }),
      ));
    await vi.waitFor(() => expect(document.querySelector('h1')?.textContent).toBe('Sign In'));
    await openFromMenu('settings');
    expectLink();
    expect(document.body.innerHTML).not.toContain('evil.example');
  });

  it('is a plain new tab in the browser', () => {
    const open = vi.spyOn(mobile, 'openExternalUrl').mockImplementation(() => {});
    mount(CloudAccountDeletionLink);
    // jsdom can't navigate.
    let followed = false;
    window.addEventListener('click', (e) => { followed = !e.defaultPrevented; e.preventDefault(); }, { once: true });
    click();
    expect(followed).toBe(true);
    expect(open).not.toHaveBeenCalled();
  });

  it('opens the system browser from the apps, once', () => {
    enterNative(async () => null);
    const open = vi.spyOn(mobile, 'openExternalUrl').mockImplementation(() => {});
    // Installed before the shell renders, as in main.tsx.
    const other = vi.fn();
    const nativeOpen = window.open;
    mobile.installExternalLinkHandler(other);
    window.open = nativeOpen;
    mount(CloudAccountDeletionLink);
    expect(click().defaultPrevented).toBe(true);
    expect(open.mock.calls).toEqual([[URL]]);
    expect(other).not.toHaveBeenCalled();
  });

  it('stays out of the setup of a self-hosted fort', () => {
    mount(() => <SetupForm fort="home" onComplete={() => {}} />);
    flush();
    expect(document.querySelector('h1')!.textContent).toBe('Create Admin Account');
    expect([...document.querySelectorAll('void-input')].map((el) => el.getAttribute('name')))
      .toEqual(['email', 'username', 'password', 'confirmPassword']);
    expect(link()).toBeNull();
    expect(document.body.textContent).not.toContain('Cloud');
  });
});
