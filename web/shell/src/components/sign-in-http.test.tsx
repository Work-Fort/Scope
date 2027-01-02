// SPDX-License-Identifier: Apache-2.0
/**
 * Product requirement: Forts on plain HTTP are supported. The shell warns, and the user
 * decides; it never blocks them, and an app never goes over HTTP unasked.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { savedSettings } from '../lib/saved-settings.fixture';
import { render } from '@solidjs/web';
import SignInForm from './sign-in-form';
import { leave, loadForts } from '../lib/forts';
import type { StartFortLoginResponse } from '../lib/mobile';
import { enterNative, leaveNative } from '../lib/native.fixture';

vi.mock('../lib/host', async (original) => (await import('../lib/native.fixture')).hostWithNative(original));

/** Vitest's jsdom: only it can move the page to another origin. */
declare const jsdom: { reconfigure(settings: { url: string }): void };
const PAGE = window.location.href;

const AUTH = 'https://id.example.com/authorize?state=s';
const ready: StartFortLoginResponse = { status: 'ready', auth_url: AUTH, state: 's' };
const needsHttp = (host: string): StartFortLoginResponse => ({
  status: 'http_fallback_required', http_url: `http://${host}`, https_url: `https://${host}`, reason: 'connection refused',
});

let dispose: (() => void) | undefined;

const mount = (fort = 'default', onComplete = () => {}) => {
  const root = document.createElement('div');
  document.body.append(root);
  dispose = render(() => <SignInForm fort={fort} onComplete={onComplete} />, root);
};
const unmount = () => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = '';
};
const settle = () => new Promise((r) => setTimeout(r, 20));
const warning = () => document.querySelector('void-banner[color="warning"]');
const button = (label: string) => [...document.querySelectorAll('void-button')].find((b) => b.textContent === label);
const click = (el: Element | null | undefined) => el!.dispatchEvent(new CustomEvent('void-click', { bubbles: true }));
const field = (name: string) => document.querySelector(`void-input[name="${name}"]`);
const type = (name: string, value: string) =>
  field(name)!.dispatchEvent(new CustomEvent('void-input', { bubbles: true, detail: { value } }));
const submit = (name: string) =>
  field(name)!.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

afterEach(() => {
  unmount();
  leaveNative();
  jsdom.reconfigure({ url: PAGE });
  savedSettings.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('signing in to an HTTP Fort in an app', () => {
  /** The app's host: `answer` is what it says to `start_fort_login`. */
  const host = (answer: (args: { fortUrl: string; allowInsecureHttp: boolean }) => StartFortLoginResponse) => {
    const invoke = vi.fn(async (command: string, args?: any): Promise<unknown> => {
      if (command === 'start_fort_login') return answer(args);
      return null;
    });
    enterNative(invoke);
    const calls = (command: string) => invoke.mock.calls.filter(([c]) => c === command).map(([, args]) => args);
    return { logins: () => calls('start_fort_login'), opened: () => calls('open_external_url') };
  };
  /** Like the Go host: plain HTTP to another machine needs the user's consent. */
  const asking = () => host((a) => (a.allowInsecureHttp ? ready : needsHttp(a.fortUrl.replace(/^http:\/\//, ''))));

  const signIn = async (address: string) => {
    await vi.waitFor(() => expect(field('fort_url')).not.toBeNull());
    await settle();
    type('fort_url', address);
    await settle();
    submit('fort_url');
  };
  const warned = (address: string) => vi.waitFor(() => expect(warning()?.textContent).toContain(address));

  it.each(['fort.lan', 'http://fort.lan'])('warns about %s, and neither retries nor opens a browser by itself', async (address) => {
    const { logins, opened } = asking();
    mount();
    await signIn(address);
    await warned('http://fort.lan');
    expect(warning()!.querySelector('void-banner-title')!.textContent).toBe('Unencrypted HTTP connection');
    expect(warning()!.querySelector('void-banner-description')!.textContent).toBe(
      'Could not connect securely over HTTPS (https://fort.lan). http://fort.lan responded over plain HTTP, which does not encrypt credentials or traffic.',
    );
    await settle();
    expect(logins()).toEqual([expect.objectContaining({ fort: 'default', fortUrl: address, allowInsecureHttp: false })]);
    expect(opened()).toEqual([]);
  });

  it('stops when the user declines, and asks again next time', async () => {
    const { logins, opened } = asking();
    mount();
    await signIn('fort.lan');
    await warned('http://fort.lan');
    click(button('Cancel'));
    await vi.waitFor(() => expect(warning()).toBeNull());
    await settle();
    expect(logins()).toHaveLength(1);
    expect(opened()).toEqual([]);

    submit('fort_url');
    await warned('http://fort.lan');
    expect(logins().map((a) => a.allowInsecureHttp)).toEqual([false, false]);
    expect(opened()).toEqual([]);
  });

  it('signs in over the offered HTTP address once the user proceeds', async () => {
    const { logins, opened } = asking();
    mount();
    await signIn('fort.lan');
    await warned('http://fort.lan');
    click(button('Continue over HTTP'));
    await vi.waitFor(() => expect(opened()).toEqual([{ url: AUTH }]));
    expect(logins()).toEqual([
      expect.objectContaining({ fortUrl: 'fort.lan', allowInsecureHttp: false }),
      expect.objectContaining({ fort: 'default', fortUrl: 'http://fort.lan', allowInsecureHttp: true }),
    ]);
    await vi.waitFor(() => expect(warning()).toBeNull());
  });

  it('says why when only the identity provider of an HTTPS Fort is on HTTP', async () => {
    const reason = 'issuer_url: plain http (http://id.lan)';
    const { logins, opened } = host((a) => (a.allowInsecureHttp
      ? ready
      : { status: 'http_fallback_required', http_url: 'https://fort.example.com', https_url: 'https://fort.example.com', reason }));
    mount();
    await signIn('fort.example.com');
    await warned(reason);
    expect(opened()).toEqual([]);
    click(button('Continue over HTTP'));
    await vi.waitFor(() => expect(opened()).toEqual([{ url: AUTH }]));
    expect(logins()[1]).toMatchObject({ fortUrl: 'https://fort.example.com', allowInsecureHttp: true });
  });

  it('does not carry the consent over to another address', async () => {
    const { logins, opened } = asking();
    mount();
    await signIn('one.lan');
    await warned('http://one.lan');
    click(button('Continue over HTTP'));
    await vi.waitFor(() => expect(opened()).toHaveLength(1));

    await signIn('two.lan');
    await warned('http://two.lan');
    expect(logins().at(-1)).toMatchObject({ fortUrl: 'two.lan', allowInsecureHttp: false });
    expect(opened()).toHaveLength(1);

    // Nor does an open question stay for an address that it was not about.
    type('fort_url', 'three.lan');
    await vi.waitFor(() => expect(warning()).toBeNull());
  });

  // Picking another Fort loads the page again (`openFort`), so its form is a new one.
  it('asks again for another Fort of the app', async () => {
    const { logins, opened } = asking();
    mount('one');
    await signIn('one.lan');
    await warned('http://one.lan');
    click(button('Continue over HTTP'));
    await vi.waitFor(() => expect(opened()).toHaveLength(1));

    unmount();
    mount('two');
    await settle();
    expect(warning()).toBeNull();
    await signIn('two.lan');
    await warned('http://two.lan');
    expect(logins().at(-1)).toMatchObject({ fort: 'two', fortUrl: 'two.lan', allowInsecureHttp: false });
    expect(opened()).toHaveLength(1);
  });

  it.each(['https://fort.example.com', 'http://127.0.0.1:16100'])('signs in to %s without a warning', async (address) => {
    const { logins, opened } = host(() => ready);
    mount();
    await signIn(address);
    await vi.waitFor(() => expect(opened()).toEqual([{ url: AUTH }]));
    expect(warning()).toBeNull();
    expect(logins()).toEqual([expect.objectContaining({ fortUrl: address, allowInsecureHttp: false })]);
  });
});

describe('signing in on the page of a self-hosted Fort', () => {
  /** The page at `url`, of a fort with both ways to sign in. Its provider's page is an anchor: jsdom goes nowhere else. */
  const open = async (url: string, onComplete?: () => void) => {
    jsdom.reconfigure({ url });
    const fetch = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const path = String(input);
      if (path.endsWith('/api/sign-in')) return Response.json({ oidc: true, password: true });
      if (path.endsWith('/api/sign-in/start')) return Response.json({ auth_url: `${url}#provider` });
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetch);
    mount('default', onComplete);
    await vi.waitFor(() => expect(document.querySelector('[data-action="browser-sign-in"]')).not.toBeNull());
    return { asked: () => fetch.mock.calls.map(([path]) => String(path)) };
  };

  it.each(['http://fort.lan/', 'http://192.168.1.5:16100/'])('warns on %s and still goes to the sign-in page', async (url) => {
    const { asked } = await open(url);
    expect(warning()!.textContent).toBe('Unencrypted connectionThis Fort is connected over HTTP without encryption.');
    const go = document.querySelector('[data-action="browser-sign-in"]') as HTMLElement & { disabled?: boolean };
    expect(go.disabled).toBe(false);
    click(go);
    await vi.waitFor(() => expect(window.location.href).toBe(`${url}#provider`));
    expect(asked()).toContain('/forts/default/api/sign-in/start');
  });

  it('warns on plain HTTP and still takes a password', async () => {
    const done = vi.fn();
    const { asked } = await open('http://fort.lan/', done);
    expect(warning()).not.toBeNull();
    type('email', 'user@example.com');
    type('password', 'not-a-real-one');
    await settle();
    submit('email');
    await vi.waitFor(() => expect(done).toHaveBeenCalledTimes(1));
    expect(asked()).toContain('/forts/default/api/auth/v1/sign-in/email');
  });

  it.each(['https://fort.example.com/', 'http://localhost:16100/', 'http://127.0.0.1:16100/', 'http://[::1]:16100/'])('does not warn on %s', async (url) => {
    await open(url);
    expect(warning()).toBeNull();
  });
});

describe('signing in on an HTTPS page whose provider may be on plain HTTP', () => {
  const HTTP_AUTH = 'http://id.lan/authorize?state=s';

  /** The page at `url`, signed in to at `authUrl`. jsdom goes to no other origin: `went` has where it was sent. */
  const signIn = async (authUrl: string, { url = 'https://fort.example.com/', pylon = 'https://fort.example.com' } = {}) => {
    jsdom.reconfigure({ url });
    const went = vi.spyOn(leave, 'to').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path.endsWith('/api/sign-in')) return Response.json({ oidc: true, password: false });
      if (path.endsWith('/api/sign-in/start')) return Response.json({ auth_url: authUrl });
      if (path.endsWith('/api/forts')) return Response.json([{ name: 'default', pylon }]);
      return Response.json({});
    }));
    const listed = await loadForts();
    mount();
    await vi.waitFor(() => expect(go()).not.toBeNull());
    click(go());
    return { went, listed };
  };
  const go = () => document.querySelector('[data-action="browser-sign-in"]') as (HTMLElement & { disabled?: boolean }) | null;
  const warned = () => vi.waitFor(() => expect(warning()).not.toBeNull());

  it('warns before it goes to a provider on plain HTTP, and stays when the user cancels', async () => {
    const { went } = await signIn(HTTP_AUTH);
    await warned();
    expect(warning()!.querySelector('void-banner-title')!.textContent).toBe('Unencrypted sign-in page');
    expect(warning()!.querySelector('void-banner-description')!.textContent).toBe(
      "Your Fort's sign-in page (http://id.lan) uses HTTP without encryption.",
    );
    await settle();
    expect(went).not.toHaveBeenCalled();
    expect(go()!.disabled).toBe(false);

    click(button('Cancel'));
    await vi.waitFor(() => expect(warning()).toBeNull());
    await settle();
    expect(went).not.toHaveBeenCalled();

    // It asks again next time.
    click(go());
    await warned();
    expect(went).not.toHaveBeenCalled();
  });

  it('goes to the provider on plain HTTP once the user proceeds', async () => {
    const { went } = await signIn(HTTP_AUTH);
    await warned();
    click(button('Continue over HTTP'));
    await vi.waitFor(() => expect(went.mock.calls).toEqual([[HTTP_AUTH]]));
  });

  it("does not warn about the server's own HTTP way to the Fort", async () => {
    const pylon = 'http://pylon.internal:16100';
    const { went, listed } = await signIn(AUTH, { pylon });
    expect(listed).toEqual([expect.objectContaining({ name: 'default', pylon })]);
    await vi.waitFor(() => expect(went.mock.calls).toEqual([[AUTH]]));
    expect(warning()).toBeNull();
  });

  it.each(['http://127.0.0.1:16100/authorize', 'http://localhost:16100/authorize', 'http://[::1]:16100/authorize'])('goes straight to %s on this device', async (authUrl) => {
    const { went } = await signIn(authUrl);
    await vi.waitFor(() => expect(went.mock.calls).toEqual([[authUrl]]));
    expect(warning()).toBeNull();
  });

  it('does not warn twice when the page is on plain HTTP itself', async () => {
    const { went } = await signIn(HTTP_AUTH, { url: 'http://fort.lan/' });
    await vi.waitFor(() => expect(went.mock.calls).toEqual([[HTTP_AUTH]]));
    expect(document.querySelectorAll('void-banner[color="warning"]')).toHaveLength(1);
    expect(warning()!.textContent).toContain('Unencrypted connection');
  });
});
