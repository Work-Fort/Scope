import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from '../lib/saved-settings.fixture';
import { flush, type Component } from 'solid-js';
import { render } from '@solidjs/web';
import App from '../app';
import * as mobile from '../lib/mobile';
import { resetLastLocationForTests } from '../lib/last-location';
import type { FortInfo } from '../lib/api';
import { loadForts, resetFortsForTests } from '../lib/forts';
import {
  CloudAccountDeletionLink, isWorkFortCloudFort, isWorkFortCloudFortHost, isWorkFortCloudIssuer, showsCloudAccountDeletion,
} from './cloud-account-deletion';
import { SLOW_AFTER_MS } from './loading-view';
import SettingsDialog from './settings-dialog';
import SetupForm from './setup-form';
import { enterNative, leaveNative } from '../lib/native.fixture';

vi.mock('../lib/host', async (original) => (await import('../lib/native.fixture')).hostWithNative(original));

/** Vitest's jsdom: only it can move the page to another origin. */
declare const jsdom: { reconfigure(settings: { url: string }): void };
const PAGE = window.location.href;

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
    savedSettings.clear();
    resetLastLocationForTests();
    resetFortsForTests();
    leaveNative();
    jsdom.reconfigure({ url: PAGE });
    window.history.replaceState(null, '', '/');
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const CLOUD = { pylon: 'https://demo.wfort.cc' };
  const fortsWith = (info: Partial<FortInfo>, ...names: string[]) =>
    Response.json(names.map((name) => ({ name, local: false, ...info })));
  const forts = (...names: string[]) => fortsWith(CLOUD, ...names);
  const pages: [string, string, (url: string) => Promise<Response>, string][] = [
    ['the sign-in page', '/forts/home', (url) =>
      Promise.resolve(
        url === '/api/forts' ? forts('home')
          : url.endsWith('/api/services') ? Response.json({ fort: 'home', services: [], conflicts: [] })
            : Response.json({ authenticated: false }),
      ), 'h1'],
    ['the sign-in page of a fort that is down', '/forts/down', (url) =>
      url === '/api/forts' ? Promise.resolve(forts('down')) : Promise.reject(new TypeError('Failed to fetch')),
    '[data-action="retry-methods"]'],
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
      // No fort is known to be on WorkFort Cloud there, unless the page itself is.
      if (there === '.fort-picker__message') {
        expect(link()).toBeNull();
        return;
      }
      await vi.waitFor(expectLink);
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
      url === '/api/forts' ? Promise.resolve(forts('hangs')) : new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(document.querySelector('.fort-loading .loading-view__text')!.textContent).toBe('Loading hangs');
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

  const cloudForts: [string, Partial<FortInfo>][] = [
    ['a WorkFort Cloud address', CLOUD],
    ['a managed fort on a domain of its own', { pylon: 'https://fort.acme.com', oidc_issuer: 'https://auth.wfort.cc/realms/acme' }],
    ['the central sign-in of WorkFort Cloud', { pylon: 'https://fort.acme.com', oidc_issuer: 'https://oidc.workfort.app' }],
  ];
  const otherForts: [string, Partial<FortInfo>][] = [
    ['a self-hosted fort', { pylon: 'https://fort.example.com', oidc_issuer: 'https://id.example.com' }],
    ['Local WorkFort', { pylon: 'http://127.0.0.1:17000', oidc_issuer: 'http://127.0.0.1:17001', local: true }],
    ['a name that ends like the domain', { pylon: 'https://evil-wfort.cc' }],
    ['a name that starts like the domain', { pylon: 'https://wfort.cc.evil.com' }],
    ['a user name that looks like the domain', { pylon: 'https://demo.wfort.cc@evil.com' }],
    ['the domain itself', { pylon: 'https://wfort.cc' }],
    ['the website of WorkFort', { pylon: 'https://demo.workfort.app' }],
    ['plain HTTP', { pylon: 'http://demo.wfort.cc', oidc_issuer: 'http://auth.wfort.cc/realms/x' }],
    ['a host below the issuer', { oidc_issuer: 'https://evil.auth.wfort.cc' }],
    ['a host that starts like the issuer', { oidc_issuer: 'https://oidc.workfort.app.evil.com' }],
    ['plain HTTP to the central sign-in', { oidc_issuer: 'http://oidc.workfort.app' }],
    ['no address', {}],
  ];

  /** Settings as the menu of the fort's sign-in page opens it. */
  const openSettingsOf = async (info: Partial<FortInfo>) => {
    openApp('/forts/home', (url) =>
      url === '/api/forts' ? Promise.resolve(fortsWith(info, 'home')) : Promise.reject(new TypeError('Failed to fetch')));
    await vi.waitFor(() => expect(document.querySelector('[data-action="retry-methods"]')).not.toBeNull());
    await openFromMenu('settings');
  };
  const expectNothing = () => {
    expect(document.querySelector('.settings-panel')).not.toBeNull();
    expect(link()).toBeNull();
    expect(document.querySelector('[data-cloud-account-settings]')).toBeNull();
    // Nor an empty frame.
    expect(document.querySelector('[aria-label="WorkFort Cloud account"]')).toBeNull();
  };

  it.each(cloudForts)('Settings has it for %s', async (_, info) => {
    expect(isWorkFortCloudFort(info)).toBe(true);
    await openSettingsOf(info);
    await vi.waitFor(expectLink);
  });

  it.each(otherForts)('Settings does not have it for %s', async (_, info) => {
    expect(isWorkFortCloudFort(info)).toBe(false);
    await openSettingsOf(info);
    expectNothing();
  });

  it('Settings does not have it before there is a fort', () => {
    mount(() => <SettingsDialog open onClose={() => {}} />);
    expectNothing();
  });

  it('goes by the fort on the page, and on the picker by any of them', async () => {
    vi.stubGlobal('fetch', async () => Response.json([
      { name: 'cloud', local: false, ...CLOUD }, { name: 'own', local: false, pylon: 'https://fort.example.com' },
    ]));
    await loadForts();
    expect(showsCloudAccountDeletion()).toBe(true);
    expect(showsCloudAccountDeletion('own')).toBe(false);
    expect(showsCloudAccountDeletion('cloud')).toBe(true);
    window.history.replaceState(null, '', '/forts/own/chat');
    expect(showsCloudAccountDeletion()).toBe(false);
    window.history.replaceState(null, '', '/forts/cloud/chat');
    expect(showsCloudAccountDeletion()).toBe(true);
  });

  it('in a browser, the page on WorkFort Cloud is enough; in the apps its address says nothing', async () => {
    jsdom.reconfigure({ url: 'https://demo.wfort.cc/' });
    await openSettingsOf({ local: true });
    await vi.waitFor(expectLink);
    enterNative(async () => null);
    expect(showsCloudAccountDeletion()).toBe(false);
    leaveNative();
    jsdom.reconfigure({ url: 'https://fort.example.com/' });
    expect(showsCloudAccountDeletion()).toBe(false);
  });

  it('takes hosts in any case and with a trailing dot, and nothing that is no host', () => {
    for (const host of ['demo.wfort.cc', 'DEMO.wfort.cc.', 'https://Demo.WFORT.cc./x']) {
      expect(isWorkFortCloudFortHost(host), host).toBe(true);
    }
    for (const host of [undefined, '', 'wfort.cc', '.wfort.cc', 'evil-wfort.cc', 'evil.com/a.wfort.cc', 'https://', 'ftp://demo.wfort.cc']) {
      expect(isWorkFortCloudFortHost(host), String(host)).toBe(false);
    }
    expect(isWorkFortCloudIssuer('https://AUTH.wfort.cc./realms/x')).toBe(true);
    for (const issuer of [undefined, '', 'auth.wfort.cc', 'https://demo.wfort.cc', 'https://workfort.app']) {
      expect(isWorkFortCloudIssuer(issuer), String(issuer)).toBe(false);
    }
  });

  describe('is reachable', () => {
    it('in Settings, apart from forts, plans and store subscriptions', async () => {
      vi.stubGlobal('fetch', async () => forts('home'));
      await loadForts();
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
        url === '/api/forts' ? fortsWith({ ...CLOUD, account_deletion_url: evil } as Partial<FortInfo>, 'home')
          : url.endsWith('/api/services')
          ? Response.json({ fort: 'home', services: [], conflicts: [], passport_url: evil, account_deletion_url: evil })
          : Response.json({ authenticated: false, account_deletion_url: evil }),
      ));
    await vi.waitFor(() => expect(document.querySelector('h1')?.textContent).toBe('Sign In'));
    await openFromMenu('settings');
    await vi.waitFor(expectLink);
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
